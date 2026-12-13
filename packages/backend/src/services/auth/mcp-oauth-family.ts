import * as Orm from "@maple-dev/effect-orm/database"
import * as PG from "@maple-dev/effect-orm/postgres"
import type { MapleDb, MapleDbError } from "@maple/db/client"
import { ApiKeys, McpOAuthRefreshTokens } from "@maple/db/tables"
import type { ApiKeyId, OrgId, UserId } from "@maple/domain/http"
import { Number as Num, Effect, Order, Array as Arr } from "effect"

/**
 * Refresh-family revocation, shared rather than private to `McpOAuthService`.
 *
 * A family is the durable half of an MCP grant: the visible `api_keys` row is
 * re-minted hourly, so flipping `revoked` on it alone is a no-op the next
 * rotation undoes. Every path that ends a grant (reuse detection, the OAuth
 * revocation endpoint, the API-keys UI, and a member losing their membership)
 * has to come through here. Run them inside the caller's transaction.
 */

/**
 * The grant's absolute ceiling, independent of rotation. `expires_at` is
 * reset on every refresh, so without this a client that rotates once a month
 * holds an MCP credential forever. A quarter is long enough that no healthy
 * client is ever interrupted (it re-consents once) and short enough that a
 * grant which escaped every revocation path still dies on its own.
 */
export const REFRESH_FAMILY_ABSOLUTE_TTL_MS = Num.multiply(
	Num.multiply(Num.multiply(Num.multiply(90, 24), 60), 60),
	1000,
)

/**
 * Serialize every mutation of one MCP refresh family (rotation vs. revocation)
 * behind a transaction-scoped advisory lock, acquired before any row locks on
 * `mcp_oauth_refresh_tokens` or `api_keys` so concurrent refresh and revocation
 * cannot race or AB-BA deadlock.
 */
export const lockRefreshFamily = (orm: MapleDb, familyId: string): Effect.Effect<void, MapleDbError> =>
	orm
		.execute(Orm.sql`select pg_advisory_xact_lock(hashtext(${`mcp_oauth_family:${familyId}`}))`)
		.pipe(Effect.asVoid)

/**
 * Lock every refresh family reachable from `accessKeyIds` in deterministic order
 * before updating `api_keys`, keeping the global lock order
 * `advisory_lock(familyId) -> mcp_oauth_refresh_tokens -> api_keys`.
 */
export const lockFamiliesForAccessKeys = (
	orm: MapleDb,
	accessKeyIds: ReadonlyArray<ApiKeyId>,
): Effect.Effect<void, MapleDbError> => {
	const [first, ...rest] = accessKeyIds
	if (first === undefined) return Effect.void
	return Effect.flatMap(
		orm.run(
			PG.from(McpOAuthRefreshTokens)
				.select("familyId")
				.where(($) => [$.accessKeyId.in_(first, ...rest)]),
		),
		(rows) => {
			const familyIds = Arr.sort([...new Set(Arr.map(rows, (row) => row.familyId))], Order.String)
			return Effect.forEach(familyIds, (familyId) => lockRefreshFamily(orm, familyId), {
				discard: true,
			})
		},
	)
}

/** Revoke a whole family and every access key it has ever minted. */
export const revokeRefreshFamily = (
	orm: MapleDb,
	familyId: string,
	now: number,
): Effect.Effect<void, MapleDbError> =>
	Effect.gen(function* () {
		yield* lockRefreshFamily(orm, familyId)
		const family = yield* orm.run(
			PG.from(McpOAuthRefreshTokens)
				.select("accessKeyId")
				.where(($) => [$.familyId.eq(familyId)]),
		)
		yield* orm.run(
			PG.update(McpOAuthRefreshTokens)
				.set({ revokedAt: now })
				.where(($) => [$.familyId.eq(familyId), $.revokedAt.isNull()]),
		)
		const [first, ...rest] = Arr.map(family, (item) => item.accessKeyId)
		if (first !== undefined) {
			yield* orm.run(
				PG.update(ApiKeys)
					.set({ revoked: true, revokedAt: now })
					.where(($) => [$.id.in_(first, ...rest)]),
			)
		}
	})

const revokeFamilies = (
	orm: MapleDb,
	rows: ReadonlyArray<{ readonly familyId: string }>,
	now: number,
): Effect.Effect<number, MapleDbError> => {
	const familyIds = Arr.sort([...new Set(Arr.map(rows, (row) => row.familyId))], Order.String)
	return Effect.forEach(familyIds, (familyId) => revokeRefreshFamily(orm, familyId, now), {
		discard: true,
	}).pipe(Effect.as(familyIds.length))
}

/**
 * Revoke every family reachable from these access-key ids. This is the bridge
 * from "the user revoked the key they can see" to "the grant behind it dies".
 */
export const revokeFamiliesForAccessKeys = (
	orm: MapleDb,
	accessKeyIds: ReadonlyArray<ApiKeyId>,
	now: number,
): Effect.Effect<number, MapleDbError> => {
	const [first, ...rest] = accessKeyIds
	if (first === undefined) return Effect.succeed(0)
	return Effect.flatMap(
		orm.run(
			PG.from(McpOAuthRefreshTokens)
				.select("familyId")
				.where(($) => [$.accessKeyId.in_(first, ...rest)]),
		),
		(rows) => revokeFamilies(orm, rows, now),
	)
}

/** Revoke every family a user holds in one organization, or in all of them when `orgId` is null. */
export const revokeRefreshFamiliesForMember = (
	orm: MapleDb,
	orgId: OrgId | null,
	userId: UserId,
	now: number,
): Effect.Effect<number, MapleDbError> =>
	Effect.flatMap(
		orm.run(
			PG.from(McpOAuthRefreshTokens)
				.select("familyId")
				.where(($) => [orgId === null ? undefined : $.orgId.eq(orgId), $.userId.eq(userId)]),
		),
		(rows) => revokeFamilies(orm, rows, now),
	)
