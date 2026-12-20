// Where a pasted cost credential lives: sealed in `cost_connections`, one per org and provider.
// Saving one makes the provider's cost source, replacing it keeps the source and its history,
// removing it removes the source. A provider checks its credential with its vendor before saving.
import * as PG from "@maple-dev/effect-orm/postgres"
import { CostConnections } from "@maple/db/tables"
import { CostConnectionPersistenceError, CostConnectionValidationError } from "@maple/domain/http"
import type { OrgId, UserId } from "@maple/primitives"
import { Clock, Context, Duration, Effect, Layer, Option, Redacted, Schema, String as Str } from "effect"
import { randomUUID } from "node:crypto"
import { Database } from "@maple/backend-platform/DatabaseLive"
import { makeDbExecute } from "@maple/backend-platform/db-execute"
import { Env } from "@maple/backend-platform/Env"
import { openSecret, sealSecret, secretKeyringFromEnv } from "@maple/backend-platform/SecretBox"
import { costConnectionSecretSlot } from "@maple/backend-platform/secret-slots"
import { CostProviderError, type CostPullSource } from "./CostProvider"
import {
	type CostConnectionProvider,
	reconcileCostConnectionSources,
	resetCostSourceForCredential,
} from "./cost-connection-sources"

/** `secret`: the deployment's key could not seal or open the value. `database`: Postgres failed. */
export class CostConnectionStoreError extends Schema.TaggedError<CostConnectionStoreError>()(
	"@maple/backend/cost/CostConnectionStoreError",
	{
		message: Schema.String,
		reason: Schema.Literals(["database", "secret"]),
	},
) {}

const secretFailed = (message: string) => new CostConnectionStoreError({ message, reason: "secret" })

/** Shared validation error helper for pasted-credential cost connection services. */
export const refused = (message: string) => new CostConnectionValidationError({ message })

/** Shared `CostConnectionStoreError -> CostConnectionPersistenceError` mapper. */
export const toPersistenceError = (error: CostConnectionStoreError) =>
	new CostConnectionPersistenceError({ message: error.message })

export const COST_CREDENTIAL_VALIDATE_TIMEOUT = Duration.seconds(20)

export interface CostConnectionServiceApi {
	readonly set: (
		orgId: OrgId,
		userId: UserId,
		credential: string,
	) => Effect.Effect<
		{ readonly accountId: string; readonly accountLabel: string },
		CostConnectionPersistenceError | CostConnectionValidationError
	>
	readonly remove: (orgId: OrgId) => Effect.Effect<void, CostConnectionPersistenceError>
}

export interface CostConnectionMethodsSpec {
	readonly connections: CostConnectionStoreApi
	readonly provider: CostConnectionProvider
	readonly serviceName: string
	readonly isValidCredential: (credential: string) => boolean
	readonly invalidCredentialMessage: string
	readonly validate: (
		secret: Redacted.Redacted,
		orgId: OrgId,
	) => Effect.Effect<
		{ readonly accountId: string; readonly accountLabel: string },
		CostConnectionPersistenceError | CostConnectionValidationError
	>
	readonly timeoutMessage?: string
	readonly otherAccountMessage: string | ((accountId: string) => string)
}

/** Shared `set` / `remove` implementation for pasted-credential cost connection services. */
export const makeCostConnectionMethods = (spec: CostConnectionMethodsSpec): CostConnectionServiceApi => {
	const set = Effect.fn("CostConnectionStore.set")(function* (
		orgId: OrgId,
		userId: UserId,
		rawCredential: string,
	) {
		yield* Effect.annotateCurrentSpan({
			orgId,
			"cost.provider": spec.provider,
			"cost.service": spec.serviceName,
		})
		const credential = Str.trim(rawCredential)
		if (!spec.isValidCredential(credential)) {
			return yield* refused(spec.invalidCredentialMessage)
		}
		const secret = Redacted.make(credential)
		const validated = spec.validate(secret, orgId)
		const account =
			spec.timeoutMessage === undefined
				? yield* validated
				: yield* validated.pipe(
						Effect.timeoutOrElse({
							duration: COST_CREDENTIAL_VALIDATE_TIMEOUT,
							orElse: () =>
								Effect.fail(
									new CostConnectionPersistenceError({
										message: spec.timeoutMessage ?? "",
									}),
								),
						}),
					)
		const saved = yield* spec.connections
			.save({ orgId, userId, provider: spec.provider, secret, ...account })
			.pipe(Effect.mapError(toPersistenceError))
		if (saved === "other_account") {
			const message =
				typeof spec.otherAccountMessage === "function"
					? spec.otherAccountMessage(account.accountId)
					: spec.otherAccountMessage
			return yield* refused(message)
		}
		return account
	})

	const remove = Effect.fn("CostConnectionStore.remove")(function* (orgId: OrgId) {
		yield* Effect.annotateCurrentSpan({
			orgId,
			"cost.provider": spec.provider,
			"cost.service": spec.serviceName,
		})
		yield* spec.connections.remove(orgId, spec.provider).pipe(Effect.mapError(toPersistenceError))
	})

	return { set, remove }
}

/** A failed `load`, as what the sync does next: a credential that will not open needs replacing. */
export const loadFailureOf =
	(provider: CostConnectionProvider) =>
	(error: CostConnectionStoreError): CostProviderError =>
		new CostProviderError({
			message: error.reason === "secret" ? error.message : "Cost connection database error",
			provider,
			reason: error.reason === "secret" ? "auth" : "upstream",
			requests: 0,
		})

export interface CostConnectionInput {
	readonly orgId: OrgId
	readonly userId: UserId
	readonly provider: CostConnectionProvider
	readonly secret: Redacted.Redacted
	/** The vendor's account the credential reads, as the vendor answered when it was checked. */
	readonly accountId: string
	readonly accountLabel: string
}

export interface CostConnectionCredential {
	readonly secret: Redacted.Redacted
	readonly accountId: string
}

export interface CostConnectionStoreApi {
	/**
	 * Seals and saves the credential, and makes the provider's cost source. `other_account`: the org's
	 * source reads another account, whose days this one's spend would overwrite, so nothing is written.
	 */
	readonly save: (
		input: CostConnectionInput,
	) => Effect.Effect<"saved" | "other_account", CostConnectionStoreError>
	/** Deletes the credential and its cost source. */
	readonly remove: (
		orgId: OrgId,
		provider: CostConnectionProvider,
	) => Effect.Effect<void, CostConnectionStoreError>
	/** The org's saved credential for `provider`, if any. */
	readonly current: (
		orgId: OrgId,
		provider: CostConnectionProvider,
	) => Effect.Effect<Option.Option<CostConnectionCredential>, CostConnectionStoreError>
	/** The credential a source's pull reads with; none when the connection is gone or another org's. */
	readonly load: (
		provider: CostConnectionProvider,
		source: CostPullSource,
	) => Effect.Effect<Option.Option<CostConnectionCredential>, CostConnectionStoreError>
}

export class CostConnectionStore extends Context.Service<CostConnectionStore, CostConnectionStoreApi>()(
	"@maple/backend/services/cost/CostConnectionStore",
	{
		make: Effect.gen(function* () {
			const database = yield* Database
			const env = yield* Env
			// Read at first use, not here: an unusable key must not stop the sync of other providers.
			const keyring = yield* Effect.cached(secretKeyringFromEnv(env, secretFailed))
			const dbExecute = makeDbExecute(
				database,
				"CostConnectionStore",
				(error) => new CostConnectionStoreError({ message: error.message, reason: "database" }),
			)

			const save = Effect.fn("CostConnectionStore.save")(function* (input: CostConnectionInput) {
				const { orgId, provider, accountId } = input
				yield* Effect.annotateCurrentSpan({ orgId, "maple.cost.provider": provider })
				const secrets = yield* keyring
				// Bound to the org and the provider: a row copied onto another of either no longer opens.
				const sealed = yield* sealSecret(
					secrets,
					costConnectionSecretSlot,
					{ orgId, provider },
					Redacted.value(input.secret),
					secretFailed,
				)
				const now = yield* Clock.currentTimeMillis
				const next = {
					secretCiphertext: sealed.ciphertext,
					secretIv: sealed.iv,
					secretTag: sealed.tag,
					accountLabel: input.accountLabel,
					updatedAt: now,
					updatedBy: input.userId,
				}
				const saved = yield* dbExecute((db) =>
					db.transaction(
						Effect.gen(function* () {
							// A replaced credential keeps the row's id, which the cost source points at.
							// Another account's credential matches no row.
							const [row] = yield* db.run(
								PG.insertInto(CostConnections)
									.values({
										id: randomUUID(),
										orgId,
										provider,
										accountId,
										createdAt: now,
										...next,
									})
									.onConflictDoUpdate({
										target: ["orgId", "provider"],
										set: next,
										where: ($) => $.accountId.eq(accountId),
									})
									.returning(($) => ({ id: $.id })),
							)
							if (row === undefined) return false
							// The source shows on the Cost page at once, not at the next sync tick.
							yield* reconcileCostConnectionSources(db, now, provider, orgId)
							yield* resetCostSourceForCredential(db, now, provider, orgId, row.id)
							return true
						}),
					),
				)
				return saved ? "saved" : "other_account"
			})

			const remove = Effect.fn("CostConnectionStore.remove")(function* (
				orgId: OrgId,
				provider: CostConnectionProvider,
			) {
				yield* Effect.annotateCurrentSpan({ orgId, "maple.cost.provider": provider })
				const now = yield* Clock.currentTimeMillis
				yield* dbExecute((db) =>
					db.transaction(
						Effect.gen(function* () {
							yield* db.run(
								PG.deleteFrom(CostConnections).where(($) => [
									$.orgId.eq(orgId),
									$.provider.eq(provider),
								]),
							)
							yield* reconcileCostConnectionSources(db, now, provider, orgId)
						}),
					),
				)
			})

			const find = Effect.fnUntraced(function* (
				orgId: OrgId,
				provider: CostConnectionProvider,
				connectionRef: string | undefined,
			) {
				// By org and provider as well as id: a source never reads another org's credential.
				const [row] = yield* dbExecute((db) =>
					db.run(
						PG.from(CostConnections)
							.select()
							.where(($) => [
								$.orgId.eq(orgId),
								$.provider.eq(provider),
								...(connectionRef === undefined ? [] : [$.id.eq(connectionRef)]),
							])
							.limit(1),
					),
				)
				if (row === undefined) return Option.none<CostConnectionCredential>()
				const secrets = yield* keyring
				const secret = yield* openSecret(
					secrets,
					costConnectionSecretSlot,
					{ orgId: row.orgId, provider: row.provider },
					{ ciphertext: row.secretCiphertext, iv: row.secretIv, tag: row.secretTag },
					secretFailed,
				)
				return Option.some<CostConnectionCredential>({
					secret: Redacted.make(secret),
					accountId: row.accountId,
				})
			})

			const current = Effect.fn("CostConnectionStore.current")(function* (
				orgId: OrgId,
				provider: CostConnectionProvider,
			) {
				yield* Effect.annotateCurrentSpan({ orgId, "maple.cost.provider": provider })
				return yield* find(orgId, provider, undefined)
			})

			const load = Effect.fn("CostConnectionStore.load")(function* (
				provider: CostConnectionProvider,
				source: CostPullSource,
			) {
				return yield* find(source.orgId, provider, source.connectionRef)
			})

			return { save, remove, current, load } satisfies CostConnectionStoreApi
		}),
	},
) {
	static readonly layer = Layer.effect(this, this.make)
}
