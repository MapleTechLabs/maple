import * as PG from "@maple-dev/effect-orm/postgres"
import type { MapleDb } from "@maple/db/client"
import { DigestSubscriptions } from "@maple/db/tables"
import type { OrgId, UserId } from "@maple/primitives"

// Null org covers all memberships on user deletion.
/** Disabled the way the daily Clerk reconcile disables a departed member: opt-out stamps stay. */
export const disableDigests = (db: MapleDb, orgId: OrgId | null, userId: UserId, now: number) =>
	db.run(
		PG.update(DigestSubscriptions)
			.set({ enabled: false, webAnalyticsEnabled: false, updatedAt: now })
			.where(($) => [orgId === null ? undefined : $.orgId.eq(orgId), $.userId.eq(userId)])
			.returning("id"),
	)
