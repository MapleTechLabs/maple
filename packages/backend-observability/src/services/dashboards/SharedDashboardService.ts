/**
 * Share links for dashboards.
 *
 * At most one live share per dashboard, enforced by a partial unique index on
 * `(org_id, dashboard_id) WHERE revoked_at IS NULL`. Revoke and rotate are the
 * same underlying move — stamp `revoked_at`, and for a rotate insert a fresh
 * row in the same transaction — so a link can never be resurrected and two
 * links can never be live at once.
 *
 * Storage keeps two derivations of the raw token: an HMAC, which is what
 * resolution looks up, and an AES-256-GCM ciphertext, which is what lets an
 * owner read their own link back at any time. The encryption key lives in the
 * Worker's secrets and never in Postgres, so a database dump on its own is
 * still not a set of working links.
 */
import {
	DashboardId,
	DashboardShare,
	DashboardShareId,
	type DashboardShareMode,
	DashboardShareTombstone,
	IsoDateTimeString,
	OrgId,
	SHARE_NOT_FOUND_MESSAGE,
	ShareNotConfiguredError,
	ShareNotFoundError,
	SharePersistenceError,
	UserId,
} from "@maple/domain/http"
import * as PG from "@maple-dev/effect-orm/postgres"
import {
	generateShareToken,
	hashShareToken,
	shareTokenSuffix,
} from "@maple/backend-platform/credential-tokens"
import { DashboardShares, type DashboardShareRow as DashboardShareTableRow } from "@maple/db/tables"
import { DateTime, Clock, Context, Effect, Layer, Option, Redacted, Schema } from "effect"
import { randomUUID } from "node:crypto"
import { Database } from "@maple/backend-platform/DatabaseLive"
import { makeDbExecute } from "@maple/backend-platform/db-execute"
import { postgresSqlState } from "@maple/backend-platform/postgres-errors"
import { Env } from "@maple/backend-platform/Env"
import { openSecret, sealSecret, secretKeyringFromEnv } from "@maple/backend-platform/SecretBox"
import { dashboardShareTokenSlot } from "@maple/backend-platform/secret-slots"

/** SQLSTATE for `unique_violation` — here, `dashboard_shares_live_unq`. */
const UNIQUE_VIOLATION = "23505"

const decodeShareIdSync = Schema.decodeUnknownSync(DashboardShareId)
const decodeShareId = Schema.decodeUnknownOption(DashboardShareId)
const decodeIsoDateTimeStringSync = Schema.decodeUnknownSync(IsoDateTimeString)

/**
 * The scope a share covers. `null` widget id means the whole dashboard.
 *
 * Passed around as an explicit value rather than an optional argument so that
 * "which scope" is never accidentally defaulted — a rotate that silently fell
 * back to the dashboard-wide row would mint a board-wide link where the caller
 * asked for a chart-wide one.
 */
export interface ShareScope {
	readonly dashboardId: DashboardId
	readonly widgetId: string | null
}

/**
 * Matches exactly one scope. Postgres compares NULL with `=` as unknown, so the
 * whole-board scope has to be selected with `is null` rather than `= null` —
 * getting this wrong silently matches nothing and reads as "not shared".
 */
type ShareColumns = PG.ColumnAccessor<typeof DashboardShares.columns>

const scopeMatches = ($: ShareColumns, scope: ShareScope) =>
	scope.widgetId === null ? $.widgetId.isNull() : $.widgetId.eq(scope.widgetId)

/** Not revoked and not past its expiry: the only rows a link may resolve to. */
const resolvable = ($: ShareColumns, now: number) => [
	$.revokedAt.isNull(),
	PG.or($.expiresAt.isNull(), $.expiresAt.gt(now)),
]

const toPersistenceError = (error: unknown) =>
	new SharePersistenceError({
		message: error instanceof Error ? error.message : "Share persistence failed",
		cause: error,
	})

type DashboardShareRow = Omit<DashboardShareTableRow, "tokenHash" | "createdBy" | "updatedBy" | "revokedAt">

const toDashboardShare = (row: DashboardShareRow, token: string) => {
	const share = {
		id: row.id,
		dashboardId: row.dashboardId,
		mode: row.mode,
		token,
		tokenSuffix: row.tokenSuffix,
		createdAt: decodeIsoDateTimeStringSync(DateTime.formatIso(DateTime.makeUnsafe(row.createdAt))),
		updatedAt: decodeIsoDateTimeStringSync(DateTime.formatIso(DateTime.makeUnsafe(row.updatedAt))),
		...(row.expiresAt === null
			? undefined
			: {
					expiresAt: decodeIsoDateTimeStringSync(
						DateTime.formatIso(DateTime.makeUnsafe(row.expiresAt)),
					),
				}),
	}

	return row.widgetId === null
		? new DashboardShare(share)
		: new DashboardShare({ ...share, widgetId: row.widgetId })
}

class ShareEncryptionKeyConfigError extends Schema.TaggedError<ShareEncryptionKeyConfigError>()(
	"@maple/backend/services/ShareEncryptionKeyConfigError",
	{ message: Schema.String },
) {}

/** Columns every read here projects. Keeps `token_hash` out of memory by default. */
const shareColumns = ($: ShareColumns) => ({
	id: $.id,
	orgId: $.orgId,
	dashboardId: $.dashboardId,
	widgetId: $.widgetId,
	mode: $.mode,
	tokenCiphertext: $.tokenCiphertext,
	tokenIv: $.tokenIv,
	tokenTag: $.tokenTag,
	tokenSuffix: $.tokenSuffix,
	createdAt: $.createdAt,
	updatedAt: $.updatedAt,
	expiresAt: $.expiresAt,
})

export interface SharedDashboardServiceApi {
	/** The live share for one scope, or `None`. Carries the decrypted token. */
	readonly get: (
		orgId: OrgId,
		scope: ShareScope,
	) => Effect.Effect<Option.Option<DashboardShare>, SharePersistenceError>

	/** Every live share on a dashboard — the board's own, plus one per widget. */
	readonly listForDashboard: (
		orgId: OrgId,
		dashboardId: DashboardId,
	) => Effect.Effect<ReadonlyArray<DashboardShare>, SharePersistenceError>

	/**
	 * Create the share for a scope, or change the mode of the one it already
	 * has. A mode change keeps the existing link, so the token comes back
	 * unchanged rather than absent. `expiresAt` (epoch ms): `undefined` keeps the
	 * current expiry (none for a new link), `null` clears it.
	 */
	readonly upsert: (
		orgId: OrgId,
		userId: UserId,
		scope: ShareScope,
		mode: DashboardShareMode,
		expiresAt?: number | null,
	) => Effect.Effect<DashboardShare, SharePersistenceError | ShareNotConfiguredError>

	/** Revoke a scope's current link and mint a replacement in one transaction. */
	readonly rotate: (
		orgId: OrgId,
		userId: UserId,
		scope: ShareScope,
	) => Effect.Effect<DashboardShare, SharePersistenceError | ShareNotConfiguredError | ShareNotFoundError>

	/** Stop sharing a scope. Idempotent: revoking an unshared scope is not an error. */
	readonly revoke: (
		orgId: OrgId,
		userId: UserId,
		scope: ShareScope,
	) => Effect.Effect<DashboardShareTombstone, SharePersistenceError>

	/**
	 * Resolve a raw token to its live share.
	 *
	 * Fails with `ShareNotFoundError` for unknown *and* revoked tokens alike —
	 * the query itself filters `revoked_at is null`, so the two cases are the
	 * same single indexed lookup and offer no timing or body distinction. A
	 * widget token whose board is not shared fails the same way, and one whose
	 * board is `org`-only resolves as `org` whatever its own mode.
	 */
	readonly resolveByToken: (
		token: string,
	) => Effect.Effect<
		{ readonly share: DashboardShare; readonly orgId: OrgId },
		SharePersistenceError | ShareNotConfiguredError | ShareNotFoundError
	>

	/**
	 * Resolve a **public** live share by its id, for the social-preview image.
	 *
	 * Separate from `resolveByToken` because the caller is different in kind: a
	 * crawler holding an image URL, with no token and no session. It therefore
	 * enforces `mode = "public"` in the query itself rather than leaving it to a
	 * branch above — an org-only board's name must not be drawable by anyone who
	 * saved an image URL, and the check belongs where it cannot be skipped.
	 *
	 * The returned share carries no token: nothing on this path needs one, and
	 * decrypting it would put a live credential into a request that never had it.
	 */
	readonly resolvePublicById: (shareId: string) => Effect.Effect<
		{
			readonly id: DashboardShareId
			readonly orgId: OrgId
			readonly dashboardId: DashboardId
			readonly widgetId: string | null
		},
		SharePersistenceError | ShareNotFoundError
	>
}

export class SharedDashboardService extends Context.Service<
	SharedDashboardService,
	SharedDashboardServiceApi
>()("@maple/backend/services/SharedDashboardService", {
	make: Effect.gen(function* () {
		const database = yield* Database
		const dbExecute = makeDbExecute(database, "SharedDashboardService", toPersistenceError)
		const env = yield* Env

		/**
		 * The HMAC key is optional in `Env` so the many suites that never touch
		 * sharing need no stub; a deployment supplies it via `alchemy.run.ts`.
		 * Absent, every operation fails here rather than hashing under a fallback,
		 * which would mint links that stop resolving the moment the real key lands.
		 */
		const requireHmacKey = Effect.suspend(() =>
			Option.match(env.MAPLE_SHARE_TOKEN_HMAC_KEY, {
				onNone: () =>
					Effect.fail(
						new ShareNotConfiguredError({
							message: "Dashboard sharing is not configured on this deployment.",
						}),
					),
				onSome: (key) => Effect.succeed(Redacted.value(key)),
			}),
		)

		/*
		 * Unlike the HMAC key this one is required in `Env` and already carries
		 * every other secret this app stores at rest, so there is no "not
		 * configured" case to model: a value that is not base64 for 32 bytes is a
		 * broken deployment, so it fails the layer build with a typed config error.
		 */
		const keyring = yield* secretKeyringFromEnv(
			env,
			(message) => new ShareEncryptionKeyConfigError({ message }),
		)

		/**
		 * A row whose token will not decrypt is a storage-integrity failure, not a
		 * missing share: the link still resolves for viewers (that path reads the
		 * HMAC), so reporting it as "not shared" would hide a live public link from
		 * the only people who can revoke it.
		 */
		const readToken = (row: DashboardShareRow) =>
			openSecret(
				keyring,
				dashboardShareTokenSlot,
				{ orgId: row.orgId, id: row.id },
				{ ciphertext: row.tokenCiphertext, iv: row.tokenIv, tag: row.tokenTag },
				() =>
					new SharePersistenceError({
						message: `Stored share token for ${row.id} could not be decrypted`,
					}),
			)

		const decodeShare = (row: DashboardShareRow) =>
			readToken(row).pipe(Effect.map((token) => toDashboardShare(row, token)))

		const loadLive = (orgId: OrgId, scope: ShareScope) =>
			dbExecute((db) =>
				db.run(
					PG.from(DashboardShares)
						.select(shareColumns)
						.where(($) => [
							$.orgId.eq(orgId),
							$.dashboardId.eq(scope.dashboardId),
							scopeMatches($, scope),
							$.revokedAt.isNull(),
						]),
				),
			)

		const get = Effect.fn("SharedDashboardService.get")(function* (orgId: OrgId, scope: ShareScope) {
			yield* Effect.annotateCurrentSpan({
				orgId,
				"maple.dashboard.id": scope.dashboardId,
				"maple.share.scope": scope.widgetId === null ? "dashboard" : "widget",
			})
			const rows = yield* loadLive(orgId, scope)
			const row = rows[0]
			if (row === undefined) return Option.none()
			const share = yield* decodeShare(row)
			return Option.some(share)
		})

		/** Every live share on a dashboard: the board's own, plus one per widget. */
		const listForDashboard = Effect.fn("SharedDashboardService.listForDashboard")(function* (
			orgId: OrgId,
			dashboardId: DashboardId,
		) {
			yield* Effect.annotateCurrentSpan({ orgId, "maple.dashboard.id": dashboardId })
			const rows = yield* dbExecute((db) =>
				db.run(
					PG.from(DashboardShares)
						.select(shareColumns)
						.where(($) => [
							$.orgId.eq(orgId),
							$.dashboardId.eq(dashboardId),
							$.revokedAt.isNull(),
						]),
				),
			)
			return yield* Effect.forEach(rows, decodeShare)
		})

		/**
		 * Mint a token and build the row. Shared by create and rotate.
		 *
		 * The share id is drawn here rather than by the database because the AAD
		 * binds the ciphertext to it — the value has to exist before the token can
		 * be encrypted for that row.
		 */
		const mintRow = Effect.fnUntraced(function* (
			orgId: OrgId,
			userId: UserId,
			scope: ShareScope,
			mode: DashboardShareMode,
			expiresAt: number | null,
			hmacKey: string,
			now: number,
		) {
			const rawToken = generateShareToken()
			const id = decodeShareIdSync(`dshare_${randomUUID()}`)
			const encrypted = yield* sealSecret(
				keyring,
				dashboardShareTokenSlot,
				{ orgId, id },
				rawToken,
				(message) => new SharePersistenceError({ message: `Share token encryption: ${message}` }),
			)
			return {
				rawToken,
				values: {
					orgId,
					id,
					dashboardId: scope.dashboardId,
					widgetId: scope.widgetId,
					mode,
					tokenHash: hashShareToken(rawToken, hmacKey),
					tokenCiphertext: encrypted.ciphertext,
					tokenIv: encrypted.iv,
					tokenTag: encrypted.tag,
					tokenSuffix: shareTokenSuffix(rawToken),
					createdAt: now,
					createdBy: userId,
					updatedAt: now,
					updatedBy: userId,
					revokedAt: null,
					expiresAt,
				},
			}
		})

		const upsert = Effect.fn("SharedDashboardService.upsert")(function* (
			orgId: OrgId,
			userId: UserId,
			scope: ShareScope,
			mode: DashboardShareMode,
			expiresAt?: number | null,
		) {
			yield* Effect.annotateCurrentSpan({
				orgId,
				"tenant.userId": userId,
				"maple.dashboard.id": scope.dashboardId,
				"maple.share.scope": scope.widgetId === null ? "dashboard" : "widget",
				"maple.share.mode": mode,
			})
			const hmacKey = yield* requireHmacKey
			const now = yield* Clock.currentTimeMillis

			// Already shared: a mode change must keep the same link working, so this
			// updates in place rather than rotating. Nothing is minted; the token
			// that comes back is the stored one, decrypted, so the caller sees the
			// same URL it had before.
			const updateMode = (shareId: DashboardShareId) =>
				Effect.gen(function* () {
					const updated = yield* dbExecute((db) =>
						db.run(
							PG.update(DashboardShares)
								.set({
									mode,
									updatedAt: now,
									updatedBy: userId,
									...Option.match(Option.fromUndefinedOr(expiresAt), {
										onNone: () => undefined,
										onSome: (expiresAt) => ({ expiresAt }),
									}),
								})
								.where(($) => [$.orgId.eq(orgId), $.id.eq(shareId), $.revokedAt.isNull()])
								.returning(shareColumns),
						),
					)

					const row = updated[0]
					if (row === undefined) {
						return yield* new SharePersistenceError({
							message: "Share disappeared while updating its mode",
						})
					}
					yield* Effect.annotateCurrentSpan("maple.share.id", row.id)
					return yield* decodeShare(row)
				})

			const existingRows = yield* loadLive(orgId, scope)
			const existing = existingRows[0]
			if (existing !== undefined) return yield* updateMode(existing.id)

			const { rawToken, values } = yield* mintRow(
				orgId,
				userId,
				scope,
				mode,
				expiresAt ?? null,
				hmacKey,
				now,
			)

			// The read above and this insert are not one transaction, and making them
			// one would not help: two concurrent creates both read "not shared", both
			// insert, and `dashboard_shares_live_unq` fails the loser either way. So
			// the loser is handled rather than prevented — a double-click producing a
			// 503 is exactly what `revoke` was made idempotent to avoid.
			const attempt = yield* database
				.execute((db) =>
					db.run(PG.insertInto(DashboardShares).values(values).returning(shareColumns)),
				)
				.pipe(
					Effect.map((rows) => ({ raced: false, rows }) as const),
					Effect.catch((error) =>
						postgresSqlState(error) === UNIQUE_VIOLATION
							? Effect.succeed({ raced: true, rows: [] } as const)
							: Effect.fail(toPersistenceError(error)),
					),
				)

			// Lost the race: behave as if this call had simply arrived second, which
			// is the update-in-place branch — the winner's share, and the winner's link.
			if (attempt.raced) {
				yield* Effect.annotateCurrentSpan("maple.share.insert_raced", true)
				const winner = (yield* loadLive(orgId, scope))[0]
				if (winner === undefined) {
					return yield* new SharePersistenceError({
						message: "Share insert conflicted but no live share was found",
					})
				}
				return yield* updateMode(winner.id)
			}

			const row = attempt.rows[0]
			if (row === undefined) {
				return yield* new SharePersistenceError({ message: "Share insert returned no row" })
			}
			yield* Effect.annotateCurrentSpan("maple.share.id", row.id)
			// The freshly minted token, not a decrypt of what was just written — same
			// value, one less round through the cipher.
			return toDashboardShare(row, rawToken)
		})

		const rotate = Effect.fn("SharedDashboardService.rotate")(function* (
			orgId: OrgId,
			userId: UserId,
			scope: ShareScope,
		) {
			yield* Effect.annotateCurrentSpan({
				orgId,
				"tenant.userId": userId,
				"maple.dashboard.id": scope.dashboardId,
				"maple.share.scope": scope.widgetId === null ? "dashboard" : "widget",
			})
			const hmacKey = yield* requireHmacKey
			const now = yield* Clock.currentTimeMillis

			// One transaction: atomically revoke the live row for this scope (fenced on
			// `revoked_at IS NULL`) and mint the replacement using the revoked row's latest
			// `mode` and `expiresAt`. Revoking first satisfies the partial unique index —
			// one live row per scope — and prevents a concurrent revoke or mode update
			// from being resurrected or reverted.
			const { row, rawToken } = yield* dbExecute((db) =>
				db.transaction(
					Effect.gen(function* () {
						const revoked = yield* db.run(
							PG.update(DashboardShares)
								.set({ revokedAt: now, updatedAt: now, updatedBy: userId })
								.where(($) => [
									$.orgId.eq(orgId),
									$.dashboardId.eq(scope.dashboardId),
									scopeMatches($, scope),
									$.revokedAt.isNull(),
								])
								.returning(($) => ({ mode: $.mode, expiresAt: $.expiresAt })),
						)
						const existing = revoked[0]
						if (existing === undefined) {
							return yield* new ShareNotFoundError({ message: SHARE_NOT_FOUND_MESSAGE })
						}
						// A new token for the same link: the mode carries over, and the expiry while it is
						// still ahead. An expired link comes back with no expiry; the dialog shows it.
						const carriedExpiry =
							existing.expiresAt !== null && existing.expiresAt > now
								? existing.expiresAt
								: null
						const { rawToken, values } = yield* mintRow(
							orgId,
							userId,
							scope,
							existing.mode,
							carriedExpiry,
							hmacKey,
							now,
						)
						const inserted = yield* db.run(
							PG.insertInto(DashboardShares).values(values).returning(shareColumns),
						)
						const row = inserted[0]
						if (row === undefined) {
							return yield* new SharePersistenceError({
								message: "Share rotate returned no row",
							})
						}
						return { row, rawToken }
					}),
				),
			)

			yield* Effect.annotateCurrentSpan("maple.share.id", row.id)
			// The freshly minted token, not a decrypt of what was just written — same
			// value, one less round through the cipher.
			return toDashboardShare(row, rawToken)
		})

		const revoke = Effect.fn("SharedDashboardService.revoke")(function* (
			orgId: OrgId,
			userId: UserId,
			scope: ShareScope,
		) {
			yield* Effect.annotateCurrentSpan({
				orgId,
				"tenant.userId": userId,
				"maple.dashboard.id": scope.dashboardId,
				"maple.share.scope": scope.widgetId === null ? "dashboard" : "widget",
			})
			const now = yield* Clock.currentTimeMillis

			const revoked = yield* dbExecute((db) =>
				db.run(
					PG.update(DashboardShares)
						// `updatedBy` too, not just the timestamp: revoked rows are kept
						// for audit, and a row that records only who *created* the link
						// cannot answer who took it down.
						.set({ revokedAt: now, updatedAt: now, updatedBy: userId })
						.where(($) => [
							$.orgId.eq(orgId),
							$.dashboardId.eq(scope.dashboardId),
							scopeMatches($, scope),
							$.revokedAt.isNull(),
						])
						.returning("id"),
				),
			)

			// Idempotent by design: "stop sharing" on a dashboard that was never
			// shared is a no-op, not a 404. The dialog can call it without first
			// checking, and a double-click cannot produce an error.
			return new DashboardShareTombstone({
				dashboardId: scope.dashboardId,
				revoked: revoked.length > 0,
			})
		})

		/**
		 * The board's own live share mode, for capping a widget link.
		 *
		 * A chart link lives inside its board's sharing. Unsharing the board kills
		 * every chart link on it, and sharing the board again brings them back with
		 * the same tokens — the widget rows are never revoked, only out-ranked.
		 * An `org` board caps a `public` chart link at `org`.
		 *
		 * Untraced: a second lookup on the viewer hot path, inside an already-traced
		 * resolve. The effective mode is annotated on that parent span instead.
		 */
		const boardMode = Effect.fnUntraced(function* (orgId: OrgId, dashboardId: DashboardId, now: number) {
			const [board] = yield* loadLive(orgId, { dashboardId, widgetId: null })
			// An expired board link ends its chart links the same way unsharing does.
			if (board === undefined || (board.expiresAt !== null && board.expiresAt <= now)) {
				return yield* new ShareNotFoundError({ message: SHARE_NOT_FOUND_MESSAGE })
			}
			return board.mode
		})

		const capByBoard = (widgetMode: DashboardShareMode, board: DashboardShareMode) =>
			board === "org" ? "org" : widgetMode

		const resolveByToken = Effect.fn("SharedDashboardService.resolveByToken")(function* (token: string) {
			const hmacKey = yield* requireHmacKey
			const tokenHash = hashShareToken(token, hmacKey)
			const now = yield* Clock.currentTimeMillis

			const rows = yield* dbExecute((db) =>
				db.run(
					PG.from(DashboardShares)
						.select(shareColumns)
						.where(($) => [$.tokenHash.eq(tokenHash), ...resolvable($, now)]),
				),
			)

			const row = rows[0]
			if (row === undefined) {
				return yield* new ShareNotFoundError({ message: SHARE_NOT_FOUND_MESSAGE })
			}

			// The share id and org, never the token or its hash.
			yield* Effect.annotateCurrentSpan({
				"maple.share.id": row.id,
				orgId: row.orgId,
				"maple.dashboard.id": row.dashboardId,
			})
			// `token` is the one the caller presented — it hashed to this row, so it
			// is by definition the stored one, and decrypting to prove that again
			// would only add a cipher round to the viewer hot path.
			let mode = row.mode
			if (row.widgetId !== null) {
				const board = yield* boardMode(row.orgId, row.dashboardId, now)
				mode = capByBoard(row.mode, board)
			}
			if (row.widgetId !== null) yield* Effect.annotateCurrentSpan("maple.share.mode", mode)
			return { share: toDashboardShare({ ...row, mode }, token), orgId: row.orgId }
		})

		const resolvePublicById = Effect.fn("SharedDashboardService.resolvePublicById")(function* (
			rawShareId: string,
		) {
			// Decoded, never cast: the value arrives from a URL, and an id that is
			// not a share id has to become the uniform "no such link" here rather
			// than a branded string the query trusts.
			const shareId = Option.getOrUndefined(decodeShareId(rawShareId))
			if (shareId === undefined) {
				return yield* new ShareNotFoundError({ message: SHARE_NOT_FOUND_MESSAGE })
			}
			const now = yield* Clock.currentTimeMillis

			const rows = yield* dbExecute((db) =>
				db.run(
					PG.from(DashboardShares)
						.select("id", "orgId", "dashboardId", "widgetId")
						.where(($) => [$.id.eq(shareId), $.mode.eq("public"), ...resolvable($, now)]),
				),
			)

			const row = rows[0]
			if (row === undefined) {
				return yield* new ShareNotFoundError({ message: SHARE_NOT_FOUND_MESSAGE })
			}

			yield* Effect.annotateCurrentSpan({
				"maple.share.id": row.id,
				orgId: row.orgId,
				"maple.dashboard.id": row.dashboardId,
			})

			// A widget card is only public while its board is.
			if (row.widgetId !== null && (yield* boardMode(row.orgId, row.dashboardId, now)) !== "public") {
				yield* Effect.annotateCurrentSpan("maple.share.mode", "org")
				return yield* new ShareNotFoundError({ message: SHARE_NOT_FOUND_MESSAGE })
			}
			return row
		})

		return {
			get,
			listForDashboard,
			upsert,
			rotate,
			revoke,
			resolveByToken,
			resolvePublicById,
		} satisfies SharedDashboardServiceApi
	}),
}) {
	static readonly layer = Layer.effect(this, this.make)
}
