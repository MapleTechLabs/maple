import * as PG from "@maple-dev/effect-orm/postgres"
import type { MapleDb } from "@maple/db/client"
import { DashboardShares } from "@maple/db/tables"
import type { OrgId, UserId } from "@maple/primitives"

// Null org covers all memberships on user deletion.
/**
 * A share link serves the board to whoever holds it, with no membership check. Revoked, not
 * deleted: the row is the audit record of the link.
 */
export const revokeShares = (db: MapleDb, orgId: OrgId | null, userId: UserId, now: number) =>
	db.run(
		PG.update(DashboardShares)
			.set({ revokedAt: now, updatedAt: now })
			.where(($) => [
				orgId === null ? undefined : $.orgId.eq(orgId),
				$.createdBy.eq(userId),
				$.revokedAt.isNull(),
			])
			.returning("id", "orgId"),
	)
