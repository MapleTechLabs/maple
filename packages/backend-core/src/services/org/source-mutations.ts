import * as PG from "@maple-dev/effect-orm/postgres"
import type { MapleDb } from "@maple/db/client"
import { Sources } from "@maple/db/tables"
import type { RetentionOverrides } from "@maple/domain/retention"
import type { OrgId, SourceId, UserId } from "@maple/primitives"
import { Effect } from "effect"

/** Drain credentials are token sources. Never cascade their cleanup into another kind of source. */
export const deleteTokenSources = (db: MapleDb, orgId: OrgId, ids: ReadonlyArray<SourceId>) =>
	ids.length === 0
		? Effect.void
		: db
				.run(
					PG.deleteFrom(Sources).where(($) => [
						$.orgId.eq(orgId),
						PG.inList($.id, ids),
						$.kind.eq("token"),
					]),
				)
				.pipe(Effect.asVoid)

/** The caller holds the organization's retention lock. */
export const setSourceRetention = (
	db: MapleDb,
	orgId: OrgId,
	sourceId: SourceId,
	overrides: RetentionOverrides,
	userId: UserId,
	now: number,
) =>
	db.run(
		PG.update(Sources)
			.set({ retentionDays: overrides, updatedAt: now, updatedBy: userId })
			.where(($) => [$.orgId.eq(orgId), $.id.eq(sourceId)]),
	)
