import * as PG from "@maple-dev/effect-orm/postgres"
import type { MapleDb } from "@maple/db/client"
import { PlanetscaleConnections, SearchConsoleSites } from "@maple/db/tables"
import type { OrgId } from "@maple/primitives"

// These resets run in the same transaction as the new OAuth grant.
// A different account invalidates site choices. Otherwise keep them and clear the old grant's backoff.
export const resetSearchConsoleSites = (
	db: MapleDb,
	orgId: OrgId,
	currentTime: number,
	change: { readonly previousExternalUserId: string | null; readonly externalUserId: string | null },
) =>
	change.previousExternalUserId === null || change.previousExternalUserId === change.externalUserId
		? db.run(
				PG.update(SearchConsoleSites)
					.set({
						lastError: null,
						nextAttemptAt: null,
						consecutiveFailures: 0,
						updatedAt: currentTime,
					})
					.where(($) => [$.orgId.eq(orgId)]),
			)
		: db.run(PG.deleteFrom(SearchConsoleSites).where(($) => [$.orgId.eq(orgId)]))

/** The previous grant's failures must not count toward revocation of the new one. */
export const resetPlanetScaleInventory = (db: MapleDb, orgId: OrgId, currentTime: number) =>
	db.run(
		PG.update(PlanetscaleConnections)
			.set({ lastInventoryError: null, updatedAt: currentTime })
			.where(($) => [$.orgId.eq(orgId)]),
	)
