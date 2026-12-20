import * as PG from "@maple-dev/effect-orm/postgres"
import type { MapleDb } from "@maple/db/client"
import { ApiKeys } from "@maple/db/tables"
import type { ApiKeyId, OrgId, UserId } from "@maple/primitives"
import type { Array as Arr } from "effect"

// These writes participate in the caller's grant, family or membership transaction.
export const insertDelegatedKey = (db: MapleDb, row: PG.InsertRowOf<typeof ApiKeys>) =>
	db.run(PG.insertInto(ApiKeys).values(row))

/** Null org means user deletion across all memberships. Count only newly retired keys. */
export const revokeMemberKeys = (db: MapleDb, orgId: OrgId | null, userId: UserId, now: number) =>
	db.run(
		PG.update(ApiKeys)
			.set({ revoked: true, revokedAt: now })
			.where(($) => [
				orgId === null ? undefined : $.orgId.eq(orgId),
				$.createdBy.eq(userId),
				$.revoked.eq(false),
			])
			.returning("id"),
	)

/** Rotation and demotion use the returned ids to tell which keys were still live. */
export const revokeActiveKeys = (db: MapleDb, ids: Arr.NonEmptyReadonlyArray<ApiKeyId>, now: number) =>
	db.run(
		PG.update(ApiKeys)
			.set({ revoked: true, revokedAt: now })
			.where(($) => [$.id.in_(...ids), $.revoked.eq(false)])
			.returning("id"),
	)

/** Family-wide and explicit OAuth revocation stamp even previously retired keys. */
export const revokeOAuthKeys = (db: MapleDb, ids: Arr.NonEmptyReadonlyArray<ApiKeyId>, now: number) =>
	db.run(
		PG.update(ApiKeys)
			.set({ revoked: true, revokedAt: now })
			.where(($) => [$.id.in_(...ids)]),
	)

export const updateActiveKeyMetadata = (
	db: MapleDb,
	id: ApiKeyId,
	metadataJson: Readonly<Record<string, unknown>>,
) =>
	db.run(
		PG.update(ApiKeys)
			.set({ metadataJson })
			.where(($) => [$.id.eq(id), $.revoked.eq(false)]),
	)
