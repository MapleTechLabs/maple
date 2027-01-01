import * as PG from "@maple-dev/effect-orm/postgres"
import type { MapleDb } from "@maple/db/client"
import { UptimeMonitors } from "@maple/db/tables"
import type { OrgId } from "@maple/domain/http"
import { Array as Arr, Effect } from "effect"

/** Names one monitor's usage event, so its removal counts once whichever way it is deleted. */
export const uptimeMonitorUsageKey = (monitorId: string, delta: 1 | -1) =>
	`uptime_monitor:${monitorId}:${delta > 0 ? "created" : "deleted"}`

/** Deletes a deleted org's monitors, states and daily counts with them; answers their ids. */
export const removeOrgMonitors = (db: MapleDb, orgId: OrgId) =>
	db
		.run(
			PG.deleteFrom(UptimeMonitors)
				.where(($) => [$.orgId.eq(orgId)])
				.returning(($) => ({ id: PG.undecoded($.id) })),
		)
		.pipe(Effect.map((removed) => Arr.map(removed, (row) => row.id)))
