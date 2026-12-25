import { randomUUID } from "node:crypto"
import {
	ApiKeyId,
	type ApiKeyKind,
	ApiKeyCreatedResponse,
	ApiKeyLookupPersistenceError,
	ApiKeyNotFoundError,
	ApiKeyPersistenceError,
	ApiKeyResponse,
	ApiKeysListResponse,
	DeviceInstallationInUseError,
	OrgId,
	type PostgresTransactionId,
	UserId,
	RoleName,
} from "@maple/domain/http"
import * as Orm from "@maple-dev/effect-orm/database"
import * as PG from "@maple-dev/effect-orm/postgres"
import { API_KEY_PREFIX, generateApiKey, hashApiKey } from "@maple/backend-platform/credential-tokens"
import { ApiKeys, type ApiKeyRow, MigrationAgents } from "@maple/db/tables"
import {
	Number as Num,
	Clock,
	Effect,
	Layer,
	Option,
	Schema,
	Context,
	String as Str,
	Array as Arr,
} from "effect"
import { Database } from "@maple/backend-platform/DatabaseLive"
import { makeDbExecute } from "@maple/backend-platform/db-execute"
import { currentTxid, readTxid } from "@maple/backend-platform/electric-txid"
import { CredentialLookupKey } from "@maple/backend-platform/CredentialLookupKey"
import {
	lockFamiliesForAccessKeys,
	revokeFamiliesForAccessKeys,
} from "@maple/backend-core/auth/mcp-oauth-family"
import { ingestKeyLookupHmacKey } from "@maple/backend-platform/Crypto"
import type * as Policy from "@maple/domain/policy"
import {
	type PinnedAuthority,
	PinnedNamespaces,
	PinnedPermissionCodes,
	pinnedGrants,
} from "@maple/backend-core/auth/pinned-authority"
import { API_KEY_DEFAULT_ROLES } from "@maple/backend-core/auth/bearer-token"
import { lockAgentOfKey, replaceMigrationKey } from "@maple/backend-core/migration/migration-agent"

export interface ResolvedApiKey {
	readonly orgId: OrgId
	readonly userId: UserId
	readonly keyId: ApiKeyId
	/** The key's display name, frozen into audit entries at write time. */
	readonly name: string
	readonly kind: ApiKeyKind
	readonly metadataJson: string | null
	/** v2 scope strings; null = legacy full access. */
	readonly scopes: ReadonlyArray<string> | null
	readonly roles: ReadonlyArray<RoleName> | null
	/** What the key acts with: its pinned roles (and codes), or everything for an unpinned key. */
	readonly permissions: Policy.Grants
	/** Optional `service.namespace` allowlist carried by a namespace-scoped custom-role key. */
	readonly namespaces?: ReadonlyArray<string> | undefined
	readonly cliManaged: boolean
	readonly mcpOAuthResource: string | null
}

const CliApiKeyMetadata = Schema.Struct({
	source: Schema.Literal("maple_cli"),
	roles: Schema.Array(RoleName),
	permissions: PinnedPermissionCodes,
	namespaces: PinnedNamespaces,
	deviceName: Schema.String,
})
const decodeCliApiKeyMetadata = Schema.decodeUnknownOption(CliApiKeyMetadata)

/**
 * Metadata written when a member mints an MCP key for themselves: the creator's
 * own roles are pinned to the key so it can never carry more authority than the
 * user who created it (an absent `roles` resolves to `root` downstream).
 */
const McpApiKeyMetadata = Schema.Struct({
	source: Schema.Literal("maple_mcp"),
	roles: Schema.Array(RoleName),
	permissions: PinnedPermissionCodes,
	namespaces: PinnedNamespaces,
})
const decodeMcpApiKeyMetadata = Schema.decodeUnknownOption(McpApiKeyMetadata)

/**
 * Metadata written when someone without `api_keys:manage` (an engineer) creates a restricted API
 * key: their roles are pinned so the key never resolves with the `root` default.
 */
const RestrictedApiKeyMetadata = Schema.Struct({
	source: Schema.Literal("maple_api_key"),
	roles: Schema.Array(RoleName),
	permissions: PinnedPermissionCodes,
	namespaces: PinnedNamespaces,
})
const decodeRestrictedApiKeyMetadata = Schema.decodeUnknownOption(RestrictedApiKeyMetadata)

/**
 * Metadata written when a signed-in app mints a credential for one of its own
 * devices. Two fields carry weight:
 *
 * - `roles` pins the *minting user's* roles onto the key, so a credential that
 *   lives on a phone can never outrank the human who created it. Without it the
 *   key would resolve with the `root` default in `ApiAuthorizationV2Live`,
 *   fenced only by its scopes.
 * - `deviceId` is what makes the credential replaceable: minting is idempotent
 *   per device, so a reinstall or a roll retires the previous key instead of
 *   leaving a live one behind on a phone nobody has any more.
 */
const DeviceApiKeyMetadata = Schema.Struct({
	source: Schema.Literal("maple_ios_widget"),
	roles: Schema.Array(RoleName),
	permissions: PinnedPermissionCodes,
	namespaces: PinnedNamespaces,
	deviceId: Schema.String,
})
const decodeDeviceApiKeyMetadata = Schema.decodeUnknownOption(DeviceApiKeyMetadata)

/** The one `source` a `kind: "device"` key may carry today. */
export const WIDGET_DEVICE_KEY_SOURCE = "maple_ios_widget"

const McpOAuthApiKeyMetadata = Schema.Struct({
	source: Schema.Literal("maple_mcp_oauth"),
	roles: Schema.Array(RoleName),
	permissions: PinnedPermissionCodes,
	namespaces: PinnedNamespaces,
	clientId: Schema.String,
	resource: Schema.String,
})
const decodeMcpOAuthApiKeyMetadata = Schema.decodeUnknownOption(McpOAuthApiKeyMetadata)

/** Metadata `source` values that pin roles onto a key. */
const ROLE_BEARING_SOURCES = [
	"maple_cli",
	"maple_mcp",
	"maple_api_key",
	"maple_mcp_oauth",
	WIDGET_DEVICE_KEY_SOURCE,
] as const

interface KeyRoleMetadata {
	readonly roles: ReadonlyArray<RoleName> | null
	readonly permissionCodes: ReadonlyArray<number> | undefined
	readonly namespaces: ReadonlyArray<string> | undefined
	readonly cliManaged: boolean
	readonly mcpOAuthResource: string | null
}

const UNPINNED: KeyRoleMetadata = {
	roles: null,
	permissionCodes: undefined,
	namespaces: undefined,
	cliManaged: false,
	mcpOAuthResource: null,
}

/** What a key acts with: its pinned roles and codes, or `root` when unpinned. */
const keyGrants = (metadata: KeyRoleMetadata): Policy.Grants =>
	pinnedGrants(metadata.roles ?? API_KEY_DEFAULT_ROLES, metadata.permissionCodes)

/**
 * Read the roles pinned onto a key by its metadata. Fails closed: metadata that
 * declares a known role-bearing `source` but doesn't decode must not fall back
 * to the null (= `root`) default, so the key is rejected outright.
 */
const readKeyRoleMetadata = (metadata: unknown): Option.Option<KeyRoleMetadata> => {
	if (typeof metadata !== "object" || metadata === null || !("source" in metadata)) {
		return Option.some(UNPINNED)
	}

	const source = (metadata as { source?: unknown }).source
	const pinned = (decoded: {
		roles: ReadonlyArray<RoleName>
		permissions?: ReadonlyArray<number>
		namespaces?: ReadonlyArray<string>
	}) => ({
		...UNPINNED,
		roles: decoded.roles,
		permissionCodes: decoded.permissions,
		namespaces: decoded.namespaces,
	})
	const cli = decodeCliApiKeyMetadata(metadata)
	if (Option.isSome(cli)) {
		return Option.some({ ...pinned(cli.value), cliManaged: true })
	}
	const mcp = decodeMcpApiKeyMetadata(metadata)
	if (Option.isSome(mcp)) {
		return Option.some(pinned(mcp.value))
	}
	const restricted = decodeRestrictedApiKeyMetadata(metadata)
	if (Option.isSome(restricted)) {
		return Option.some(pinned(restricted.value))
	}
	const device = decodeDeviceApiKeyMetadata(metadata)
	if (Option.isSome(device)) {
		return Option.some(pinned(device.value))
	}
	const mcpOAuth = decodeMcpOAuthApiKeyMetadata(metadata)
	if (Option.isSome(mcpOAuth)) {
		return Option.some({ ...pinned(mcpOAuth.value), mcpOAuthResource: mcpOAuth.value.resource })
	}

	if (typeof source === "string" && (ROLE_BEARING_SOURCES as ReadonlyArray<string>).includes(source)) {
		return Option.none()
	}
	return Option.some(UNPINNED)
}

const decodeApiKeyIdSync = Schema.decodeUnknownSync(ApiKeyId)
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))

const toPersistenceError = (error: unknown) =>
	new ApiKeyPersistenceError({
		message: error instanceof Error ? error.message : "API key persistence failed",
	})

const rowToResponse = (row: ApiKeyRow, txid?: PostgresTransactionId): ApiKeyResponse =>
	new ApiKeyResponse({
		id: row.id,
		name: row.name,
		description: row.description ?? null,
		keyPrefix: row.keyPrefix,
		kind: row.kind,
		scopes: row.scopes ?? null,
		revoked: row.revoked,
		revokedAt: row.revokedAt,
		lastUsedAt: row.lastUsedAt,
		expiresAt: row.expiresAt,
		createdAt: row.createdAt,
		createdBy: row.createdBy,
		createdByEmail: row.createdByEmail ?? null,
		...Option.match(Option.fromUndefinedOr(txid), {
			onNone: () => undefined,
			onSome: (txid) => ({ txid }),
		}),
	})

/**
 * Revoke a live key and return it whole, with the transaction id. The
 * `revoked = false` predicate is the claim: of two racing writers, one matches.
 */
const claimLive = (keyId: ApiKeyId, orgId: OrgId, now: number) =>
	PG.update(ApiKeys)
		.set({ revoked: true, revokedAt: now })
		.where(($) => [$.id.eq(keyId), $.orgId.eq(orgId), $.revoked.eq(false)])
		.returning(($) => ({ ...$, txid: currentTxid }))

/**
 * `claimLive` for a roll: the source must also be unexpired and not owned by
 * another lifecycle (device keys by their app, OAuth access keys by their
 * refresh family), so a roll can never extend or detach a credential.
 */
const claimRollable = (keyId: ApiKeyId, orgId: OrgId, now: number) =>
	PG.update(ApiKeys)
		.set({ revoked: true, revokedAt: now })
		.where(($) => {
			const source = PG.jsonText($.metadataJson, "source")
			return [
				$.id.eq(keyId),
				$.orgId.eq(orgId),
				$.revoked.eq(false),
				PG.or($.expiresAt.isNull(), $.expiresAt.gt(now)),
				$.kind.neq("device"),
				PG.or(source.isNull(), source.neq("maple_mcp_oauth")),
			]
		})
		.returning(($) => ({ ...$, txid: currentTxid }))

/** Why a roll that matched no row was refused, read from the stored row. */
const rollRefusal = (row: ApiKeyRow, now: number): string => {
	if (row.revoked) return "API key is already revoked"
	if (row.expiresAt !== null && row.expiresAt <= now) return "API key has expired"
	return "API key is managed by its client and cannot be rolled"
}

export class ApiKeysService extends Context.Service<ApiKeysService>()(
	"@maple/backend/services/ApiKeysService",
	{
		make: Effect.gen(function* () {
			const database = yield* Database
			const dbExecute = makeDbExecute(database, "ApiKeysService", toPersistenceError)
			const lookupKey = yield* CredentialLookupKey
			const hmacKey = yield* ingestKeyLookupHmacKey(
				lookupKey,
				(message) => new ApiKeyPersistenceError({ message }),
			)

			const selectById = Effect.fn("ApiKeysService.selectById")(function* (
				orgId: OrgId,
				keyId: ApiKeyId,
			) {
				yield* Effect.annotateCurrentSpan({ orgId, "maple.api_key.id": keyId })
				const rows = yield* dbExecute((db) =>
					db.run(
						PG.from(ApiKeys)
							.select()
							.where(($) => [$.id.eq(keyId), $.orgId.eq(orgId)])
							.limit(1),
					),
				)

				return Option.fromNullishOr(rows[0])
			})

			const requireById = Effect.fn("ApiKeysService.requireById")(function* (
				orgId: OrgId,
				keyId: ApiKeyId,
			) {
				yield* Effect.annotateCurrentSpan({ orgId, "maple.api_key.id": keyId })
				const row = yield* selectById(orgId, keyId)
				if (Option.isSome(row)) return row.value

				return yield* new ApiKeyNotFoundError({ keyId, message: "API key not found" })
			})

			const get = Effect.fn("ApiKeysService.get")(function* (orgId: OrgId, keyId: ApiKeyId) {
				yield* Effect.annotateCurrentSpan({ orgId, "maple.api_key.id": keyId })
				const row = yield* requireById(orgId, keyId)
				return rowToResponse(row)
			})

			/**
			 * Same visibility filter as {@link list}: hides device credentials and MCP OAuth access
			 * keys behind `ApiKeyNotFoundError` so `GET /v2/api_keys/:id` matches `GET /v2/api_keys`.
			 */
			const getManageable = Effect.fn("ApiKeysService.getManageable")(function* (
				orgId: OrgId,
				keyId: ApiKeyId,
			) {
				yield* Effect.annotateCurrentSpan({ orgId, "maple.api_key.id": keyId })
				const rows = yield* dbExecute((db) =>
					db.run(
						PG.from(ApiKeys)
							.select()
							.where(($) => {
								const source = PG.jsonText($.metadataJson, "source")
								return [
									$.id.eq(keyId),
									$.orgId.eq(orgId),
									$.kind.neq("device"),
									PG.or(source.isNull(), source.neq("maple_mcp_oauth")),
								]
							})
							.limit(1),
					),
				)
				const row = rows[0]
				if (row !== undefined) return rowToResponse(row)
				return yield* new ApiKeyNotFoundError({ keyId, message: "API key not found" })
			})

			/**
			 * The permissions a key's pinned roles (and codes) grant; none for an unpinned key (it
			 * resolves as `root`) or metadata that does not decode.
			 */
			const pinnedGrantsOf = Effect.fn("ApiKeysService.pinnedGrants")(function* (
				orgId: OrgId,
				keyId: ApiKeyId,
			) {
				const row = yield* requireById(orgId, keyId)
				return Option.flatMap(readKeyRoleMetadata(row.metadataJson), (metadata) =>
					metadata.roles === null ? Option.none() : Option.some(keyGrants(metadata)),
				)
			})

			/** Whether a coding agent got the key for a migration: such a key ends with the migration. */
			const isMigrationKey = Effect.fn("ApiKeysService.isMigrationKey")(function* (
				orgId: OrgId,
				keyId: ApiKeyId,
			) {
				const agents = yield* dbExecute((db) =>
					db.run(
						PG.from(MigrationAgents)
							.select("id")
							.where(($) => [$.orgId.eq(orgId), $.apiKeyId.eq(keyId)])
							.limit(1),
					),
				)
				return agents.length > 0
			})

			/**
			 * Whether the org holds an unrevoked key of `kind` that has authenticated at least
			 * once. The onboarding checklist reads it for "connected an MCP agent": a
			 * minted-but-unused key is intent, not a connection. An expired key counts: an
			 * OAuth client's token lasts an hour and is only renewed on its next call.
			 */
			const hasUsedKeyOfKind = Effect.fn("ApiKeysService.hasUsedKeyOfKind")(function* (
				orgId: OrgId,
				kind: ApiKeyKind,
			) {
				yield* Effect.annotateCurrentSpan({ orgId, "maple.api_key.kind": kind })
				const rows = yield* dbExecute((db) =>
					db.run(
						PG.from(ApiKeys)
							.select("id")
							.where(($) => [
								$.orgId.eq(orgId),
								$.kind.eq(kind),
								$.revoked.eq(false),
								$.lastUsedAt.isNotNull(),
							])
							.limit(1),
					),
				)
				return rows.length > 0
			})

			/**
			 * The organization's keys, **excluding device credentials**.
			 *
			 * A device key is not a thing anyone manages from the API-keys screen: it
			 * is minted, rolled, and revoked by the app that owns the phone, one per
			 * pinned organization per device. Listing them would put a dozen rows
			 * nobody created by hand in front of an admin looking for the two they
			 * did — and inviting them to revoke one just breaks a Home Screen until
			 * the app next mints again.
			 *
			 * MCP OAuth access keys are left out for the same reason: one is minted
			 * every hour per connected client. The grant behind them is managed as a
			 * connection (`McpConnectionsService`).
			 */
			const list = Effect.fn("ApiKeysService.list")(function* (orgId: OrgId) {
				yield* Effect.annotateCurrentSpan("orgId", orgId)
				const rows = yield* dbExecute((db) =>
					db.run(
						PG.from(ApiKeys)
							.select()
							.where(($) => {
								const source = PG.jsonText($.metadataJson, "source")
								return [
									$.orgId.eq(orgId),
									$.kind.neq("device"),
									PG.or(source.isNull(), source.neq("maple_mcp_oauth")),
								]
							})
							.orderBy(["createdAt", "desc"]),
					),
				)

				return new ApiKeysListResponse({
					keys: Arr.map(rows, (row) => rowToResponse(row)),
				})
			})

			const create = Effect.fn("ApiKeysService.create")(function* (
				orgId: OrgId,
				userId: UserId,
				params: {
					name: string
					description?: string
					expiresInSeconds?: number
					/** The latest the key may expire, whatever lifetime was asked for (or none). */
					expiresAtCeiling?: number
					kind?: ApiKeyKind
					scopes?: ReadonlyArray<string> | null
					createdByEmail?: string | null
					metadataJson?: unknown
				},
			) {
				yield* Effect.annotateCurrentSpan({ orgId, "tenant.userId": userId })
				const id = decodeApiKeyIdSync(randomUUID())
				yield* Effect.annotateCurrentSpan("maple.api_key.id", id)
				const rawKey = generateApiKey()
				const keyHash = hashApiKey(rawKey, hmacKey)
				const keyPrefix = Str.slice(0, 12)(rawKey) + "..."
				const now = yield* Clock.currentTimeMillis
				const requestedExpiresAt = Option.getOrUndefined(
					Option.map(Option.fromUndefinedOr(params.expiresInSeconds), (expiresInSeconds) =>
						Num.sum(now, Num.multiply(expiresInSeconds, 1000)),
					),
				)
				// Applied to the stored time, so the clock moving between a caller's check and here cannot pass it.
				const expiresAt =
					params.expiresAtCeiling === undefined
						? requestedExpiresAt
						: Num.ReducerMin.combine(
								requestedExpiresAt ?? params.expiresAtCeiling,
								params.expiresAtCeiling,
							)
				const kind: ApiKeyKind = params.kind ?? "standard"
				const scopes = params.scopes == null ? null : [...params.scopes]
				const createdByEmail = params.createdByEmail ?? null

				const inserted = yield* dbExecute((db) =>
					db.run(
						PG.insertInto(ApiKeys)
							.values({
								id,
								orgId,
								name: params.name,
								description: params.description ?? null,
								keyHash,
								keyPrefix,
								kind,
								scopes,
								expiresAt: expiresAt ?? null,
								createdAt: now,
								createdBy: userId,
								createdByEmail,
								metadataJson: params.metadataJson ?? null,
							})
							.returning(() => ({ txid: currentTxid })),
					),
				)
				const txid = readTxid(inserted)

				return new ApiKeyCreatedResponse({
					id,
					name: params.name,
					description: params.description ?? null,
					keyPrefix,
					kind,
					scopes,
					revoked: false,
					revokedAt: null,
					lastUsedAt: null,
					expiresAt: expiresAt ?? null,
					createdAt: now,
					createdBy: userId,
					createdByEmail,
					secret: rawKey,
					...Option.match(Option.fromUndefinedOr(txid), {
						onNone: () => undefined,
						onSome: (txid) => ({ txid }),
					}),
				})
			})

			/**
			 * Matches the live device credentials this app minted for one device.
			 *
			 * Containment (`@>`) rather than three column comparisons because the
			 * association lives in `metadata_json`; the source is pinned too, so a
			 * future `kind: "device"` credential for something other than the widgets
			 * cannot be caught by a widget revoke.
			 */
			const liveDeviceKeysFor =
				(orgId: OrgId, deviceId: string, userId?: UserId) =>
				($: PG.ColumnAccessor<typeof ApiKeys.columns>) => [
					$.orgId.eq(orgId),
					...(userId === undefined ? [] : [$.createdBy.eq(userId)]),
					$.kind.eq("device"),
					$.revoked.eq(false),
					PG.sql
						.cond`${$.metadataJson} @> ${encodeJson({ source: WIDGET_DEVICE_KEY_SOURCE, deviceId })}::jsonb`,
				]

			/**
			 * Mint the widget credential for one device, retiring whatever the caller had.
			 *
			 * Every ceiling here is the server's, which is the whole point of a
			 * dedicated operation rather than `create` with a `kind`: the caller
			 * names a device and nothing else, so a compromised or simply wrong
			 * client cannot ask for wider scopes, a longer life, or more authority
			 * than the human running it.
			 *
			 * Idempotent per (user, device): mint and roll are the same call, because the app
			 * re-mints on its own schedule and a phone that gets a new key must not
			 * leave the old one live. Another member's live credential for the same
			 * installation is never overwritten and fails with a conflict error.
			 */
			const replaceDeviceKey = Effect.fn("ApiKeysService.replaceDeviceKey")(function* (
				orgId: OrgId,
				userId: UserId,
				params: {
					deviceId: string
					name: string
					scopes: ReadonlyArray<string>
					expiresInSeconds: number
					/** The minting session's authority, so the key on the phone never outranks its human. */
					pinned: PinnedAuthority
					createdByEmail?: string | null
				},
			) {
				yield* Effect.annotateCurrentSpan({
					orgId,
					"tenant.userId": userId,
					"maple.device.id": params.deviceId,
				})
				const id = decodeApiKeyIdSync(randomUUID())
				const rawKey = generateApiKey()
				const keyHash = hashApiKey(rawKey, hmacKey)
				const keyPrefix = Str.slice(0, 12)(rawKey) + "..."
				const now = yield* Clock.currentTimeMillis
				const expiresAt = Num.sum(now, Num.multiply(params.expiresInSeconds, 1000))
				const scopes = [...params.scopes]
				const createdByEmail = params.createdByEmail ?? null

				const inserted = yield* dbExecute((db) =>
					db.transaction(
						Effect.gen(function* () {
							yield* db.execute(
								Orm.sql`select pg_advisory_xact_lock(hashtext(${`${orgId}:${params.deviceId}`}), hashtext('widget_device_key'))`,
							)
							// Retire the caller's own keys and any expired keys for this installation.
							yield* db.run(
								PG.update(ApiKeys)
									.set({ revoked: true, revokedAt: now })
									.where(($) => [
										...liveDeviceKeysFor(orgId, params.deviceId)($),
										PG.or($.createdBy.eq(userId), $.expiresAt.lte(now)),
									]),
							)
							const [held] = yield* db.run(
								PG.from(ApiKeys)
									.select("id")
									.where(($) => [
										...liveDeviceKeysFor(orgId, params.deviceId)($),
										$.createdBy.neq(userId),
									])
									.limit(1),
							)
							if (held !== undefined) {
								return yield* new DeviceInstallationInUseError({
									message:
										"Another member holds a live widget credential for this installation.",
								})
							}
							return yield* db.run(
								PG.insertInto(ApiKeys)
									.values({
										id,
										orgId,
										name: params.name,
										description: null,
										keyHash,
										keyPrefix,
										kind: "device",
										scopes,
										expiresAt,
										createdAt: now,
										createdBy: userId,
										createdByEmail,
										metadataJson: {
											source: WIDGET_DEVICE_KEY_SOURCE,
											...params.pinned,
											deviceId: params.deviceId,
										},
									})
									.returning(() => ({ txid: currentTxid })),
							)
						}),
					),
				)
				const txid = readTxid(inserted)

				return new ApiKeyCreatedResponse({
					id,
					name: params.name,
					description: null,
					keyPrefix,
					kind: "device",
					scopes,
					revoked: false,
					revokedAt: null,
					lastUsedAt: null,
					expiresAt,
					createdAt: now,
					createdBy: userId,
					createdByEmail,
					secret: rawKey,
					...Option.match(Option.fromUndefinedOr(txid), {
						onNone: () => undefined,
						onSome: (txid) => ({ txid }),
					}),
				})
			})

			/**
			 * Retire the caller's own widget credentials for one device. Called on
			 * sign-out, when the user leaves the organization, and when the widget is
			 * unpinned — never touches another member's credential.
			 *
			 * Returns how many it retired, so a caller can tell "revoked" from
			 * "there was nothing to revoke" without a second read.
			 */
			const revokeDeviceKeys = Effect.fn("ApiKeysService.revokeDeviceKeys")(function* (
				orgId: OrgId,
				userId: UserId,
				deviceId: string,
			) {
				yield* Effect.annotateCurrentSpan({
					orgId,
					"tenant.userId": userId,
					"maple.device.id": deviceId,
				})
				const now = yield* Clock.currentTimeMillis
				const revokedRows = yield* dbExecute((db) =>
					db.run(
						PG.update(ApiKeys)
							.set({ revoked: true, revokedAt: now })
							.where(liveDeviceKeysFor(orgId, deviceId, userId))
							.returning("id"),
					),
				)
				return revokedRows.length
			})

			const roll = Effect.fn("ApiKeysService.roll")(function* (
				orgId: OrgId,
				userId: UserId,
				keyId: ApiKeyId,
				params: {
					createdByEmail?: string | null
				},
			) {
				yield* Effect.annotateCurrentSpan({
					orgId,
					"tenant.userId": userId,
					"maple.api_key.id": keyId,
				})
				const id = decodeApiKeyIdSync(randomUUID())
				const rawKey = generateApiKey()
				const keyHash = hashApiKey(rawKey, hmacKey)
				const keyPrefix = Str.slice(0, 12)(rawKey) + "..."
				const now = yield* Clock.currentTimeMillis
				const createdByEmail = params.createdByEmail ?? null

				// The revoke of the source row is the barrier, and it runs before any other write: the
				// `revoked = false` predicate means exactly one concurrent roll can
				// claim the row, and the row lock it takes makes a second roll (or a
				// racing revoke) re-read the committed state and match zero rows. Only
				// the transaction that actually claimed the source inserts a successor,
				// so a roll/roll race can no longer mint two live keys and a
				// revoke/roll race can no longer mint a successor for a dead one.
				const rolled = yield* dbExecute((db) =>
					db.transaction(
						Effect.gen(function* () {
							yield* lockAgentOfKey(db, orgId, keyId)
							const [source] = yield* db.run(claimRollable(keyId, orgId, now))
							if (source === undefined) return undefined

							yield* db.run(
								PG.insertInto(ApiKeys).values({
									id,
									orgId,
									name: source.name,
									description: source.description ?? null,
									keyHash,
									keyPrefix,
									kind: source.kind,
									scopes: source.scopes ?? null,
									// Carry the role metadata across: a rolled key that lost it
									// would resolve with the null (= `root`) default, silently
									// escalating a CLI/MCP key beyond its creator's roles.
									metadataJson: source.metadataJson,
									// A roll replaces the secret, never the lifetime.
									expiresAt: source.expiresAt,
									createdAt: now,
									createdBy: userId,
									createdByEmail,
								}),
							)
							yield* replaceMigrationKey(db, orgId, keyId, id)
							return source
						}),
					),
				)

				if (rolled === undefined) {
					// Lost the claim (or never had one): distinguish a key that does not
					// exist from one that is revoked, expired or not rollable.
					const row = yield* requireById(orgId, keyId)
					return yield* new ApiKeyNotFoundError({ keyId, message: rollRefusal(row, now) })
				}

				const txid = readTxid([rolled])

				return new ApiKeyCreatedResponse({
					id,
					name: rolled.name,
					description: rolled.description ?? null,
					keyPrefix,
					kind: rolled.kind,
					scopes: rolled.scopes ?? null,
					revoked: false,
					revokedAt: null,
					lastUsedAt: null,
					expiresAt: rolled.expiresAt,
					createdAt: now,
					createdBy: userId,
					createdByEmail,
					secret: rawKey,
					...Option.match(Option.fromUndefinedOr(txid), {
						onNone: () => undefined,
						onSome: (txid) => ({ txid }),
					}),
				})
			})

			const revoke = Effect.fn("ApiKeysService.revoke")(function* (orgId: OrgId, keyId: ApiKeyId) {
				yield* Effect.annotateCurrentSpan({ orgId, "maple.api_key.id": keyId })
				const now = yield* Clock.currentTimeMillis

				// Conditional for the same reason `roll` is: a revoke that races a roll
				// must either claim the live row or observe that it is already dead —
				// never re-stamp `revoked_at` on a row someone else already retired
				// (which would also replicate a pointless row out through Electric).
				const revokedRows = yield* dbExecute((db) =>
					db.transaction(
						Effect.gen(function* () {
							// Acquire any MCP refresh-family advisory lock BEFORE locking `api_keys`
							// so a concurrent `McpOAuthService.refresh` cannot AB-BA deadlock.
							yield* lockFamiliesForAccessKeys(db, [keyId])
							const claimed = yield* db.run(claimLive(keyId, orgId, now))
							// An MCP key is the visible face of an OAuth grant whose refresh
							// family re-mints it hourly. Flipping `revoked` here alone was a
							// no-op the next rotation undid, so the family goes with it.
							if (claimed[0]?.kind === "mcp") {
								yield* revokeFamiliesForAccessKeys(db, [claimed[0].id], now)
							}
							return claimed
						}),
					),
				)

				// Lost the claim: either the key never existed (404) or it was already
				// revoked, in which case the stored row — not a freshly stamped copy —
				// is the truth to report back.
				const [revoked] = revokedRows
				if (revoked === undefined) {
					const stored = yield* requireById(orgId, keyId)
					return rowToResponse(stored)
				}

				return rowToResponse(revoked, readTxid(revokedRows))
			})

			const resolveByKey = Effect.fn("ApiKeysService.resolveByKey")(function* (rawKey: string) {
				if (!Str.startsWith(API_KEY_PREFIX)(rawKey)) return Option.none()

				const keyHash = hashApiKey(rawKey, hmacKey)
				const rows = yield* dbExecute((db) =>
					db.run(
						PG.from(ApiKeys)
							.select()
							.where(($) => [$.keyHash.eq(keyHash)])
							.limit(1),
					),
				)

				const row = Option.fromNullishOr(rows[0])
				if (Option.isNone(row)) return Option.none()
				if (row.value.revoked) return Option.none()
				if (row.value.expiresAt !== null) {
					const now = yield* Clock.currentTimeMillis
					if (row.value.expiresAt < now) return Option.none()
				}

				const roleMetadata = readKeyRoleMetadata(row.value.metadataJson)
				if (Option.isNone(roleMetadata)) return Option.none()
				yield* Effect.annotateCurrentSpan({
					orgId: row.value.orgId,
					"tenant.userId": row.value.createdBy,
					"maple.api_key.id": row.value.id,
				})

				return Option.some({
					orgId: row.value.orgId,
					userId: row.value.createdBy,
					keyId: row.value.id,
					name: row.value.name,
					kind: row.value.kind,
					metadataJson: row.value.metadataJson == null ? null : encodeJson(row.value.metadataJson),
					scopes: row.value.scopes ?? null,
					roles: roleMetadata.value.roles,
					permissions: keyGrants(roleMetadata.value),
					...Option.match(Option.fromUndefinedOr(roleMetadata.value.namespaces), {
						onNone: () => undefined,
						onSome: (namespaces) => ({ namespaces }),
					}),
					cliManaged: roleMetadata.value.cliManaged,
					mcpOAuthResource: roleMetadata.value.mcpOAuthResource,
				} satisfies ResolvedApiKey)
			})

			// Every API-key-authenticated request used to fire an unconditional
			// `UPDATE api_keys SET last_used_at = now()`. `api_keys` is Electric-synced
			// (electric_publication_default) and carries `last_used_at` in the browser
			// shape projection, so each of those writes decoded to a replication event
			// shipped out of PlanetScale and fanned out to every open tab in the org.
			//
			// Two gates, both needed:
			//   * the per-isolate memo skips the round trip entirely on a warm isolate;
			//   * the SQL predicate makes the write a *zero-row* UPDATE on a cold one,
			//     and Postgres writes no WAL tuple for a row it never touched. Without
			//     it, isolate churn would put us straight back to a write per request.
			//
			// The Map is built per service instance rather than at module scope: module
			// scope would share one memo across every database in a process, which breaks
			// tests that build a fresh PGlite per case.
			const LAST_USED_HEARTBEAT_MS = Num.multiply(5, 60_000)
			/** Bound on the per-isolate last-used memo; the oldest entry goes first. */
			const LAST_USED_MEMO_MAX = 10_000
			const lastUsedTouchMemo = new Map<string, number>()

			const touchLastUsed = Effect.fn("ApiKeysService.touchLastUsed")(function* (keyId: ApiKeyId) {
				yield* Effect.annotateCurrentSpan("maple.api_key.id", keyId)
				const now = yield* Clock.currentTimeMillis

				const touchedAt = lastUsedTouchMemo.get(keyId)
				if (touchedAt !== undefined && touchedAt > Num.subtract(now, LAST_USED_HEARTBEAT_MS)) {
					yield* Effect.annotateCurrentSpan("maple.api_key.last_used_memo_hit", true)
					return
				}
				yield* Effect.annotateCurrentSpan("maple.api_key.last_used_memo_hit", false)

				yield* dbExecute((db) =>
					db.run(
						PG.update(ApiKeys)
							.set({ lastUsedAt: now })
							.where(($) => [
								$.id.eq(keyId),
								PG.or(
									$.lastUsedAt.isNull(),
									$.lastUsedAt.lt(Num.subtract(now, LAST_USED_HEARTBEAT_MS)),
								),
							]),
					),
				)

				lastUsedTouchMemo.delete(keyId)
				if (lastUsedTouchMemo.size >= LAST_USED_MEMO_MAX) {
					const oldest = lastUsedTouchMemo.keys().next()
					if (oldest.done !== true) lastUsedTouchMemo.delete(oldest.value)
				}
				lastUsedTouchMemo.set(keyId, now)
			})

			const resolveByBearer = Effect.fn("ApiKeysService.resolveByBearer")(function* (
				bearerToken: string | undefined,
			) {
				if (!bearerToken || !Str.startsWith(API_KEY_PREFIX)(bearerToken)) {
					return Option.none<ResolvedApiKey>()
				}

				const resolved = yield* resolveByKey(bearerToken).pipe(
					Effect.catchTag("@maple/http/errors/ApiKeyPersistenceError", (error) =>
						Effect.fail(
							new ApiKeyLookupPersistenceError({ message: error.message, cause: error }),
						),
					),
				)
				if (Option.isSome(resolved)) {
					yield* Effect.annotateCurrentSpan({
						orgId: resolved.value.orgId,
						"tenant.userId": resolved.value.userId,
						"maple.api_key.id": resolved.value.keyId,
					})
					// Awaited, not forked. A fork — even one started immediately and bound
					// to the request scope — still lost the race on requests whose handler
					// had no further async work (`GET /mcp`): the response went out, the
					// Postgres scope closed, and the UPDATE died with CONNECTION_ENDED
					// before it reached the socket, recorded as an error span on every
					// such request. The memo and the SQL predicate already make this at
					// most one cheap UPDATE per key per heartbeat on an already-dialed
					// connection, so there is nothing worth racing for. Failure is
					// still best-effort: a missed heartbeat must never fail auth.
					yield* touchLastUsed(resolved.value.keyId).pipe(Effect.ignore)
				}
				return resolved
			})

			return {
				get,
				getManageable,
				pinnedGrants: pinnedGrantsOf,
				isMigrationKey,
				list,
				hasUsedKeyOfKind,
				create,
				roll,
				revoke,
				resolveByKey,
				resolveByBearer,
				touchLastUsed,
				replaceDeviceKey,
				revokeDeviceKeys,
			}
		}),
	},
) {
	static readonly layer = Layer.effect(this, this.make)
}
