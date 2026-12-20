import * as PG from "@maple-dev/effect-orm/postgres"
import type { MapleDb } from "@maple/db/client"
import { AnomalyIncidents } from "@maple/db/tables"
import type { AnomalyTriageStatus, OrgId } from "@maple/domain/http"
import type { AnomalyIncidentId } from "@maple/primitives"

export const setAnomalyTriageStatus = (
	db: MapleDb,
	orgId: OrgId,
	ids: readonly [AnomalyIncidentId, ...AnomalyIncidentId[]],
	triageStatus: AnomalyTriageStatus,
	nowMs: number,
) => {
	// Settling only moves a triage not yet settled (a diagnosis can beat the detector's
	// `pending`), so a late or manual change cannot overwrite one. A restart re-arms it.
	return db.run(
		PG.update(AnomalyIncidents)
			.set({ triageStatus, updatedAt: nowMs })
			.where(($) => [
				$.orgId.eq(orgId),
				$.id.in_(...ids),
				triageStatus === "pending" ? undefined : $.triageStatus.in_("none", "pending"),
			]),
	)
}
