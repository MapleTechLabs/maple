import * as Orm from "@maple-dev/effect-orm/database"
import type { MapleDb } from "@maple/db/client"
import { utcDay } from "@maple/domain/status-page"
import type { OrgId, StatusPageComponentId, UptimeMonitorId } from "@maple/primitives"
import { Effect } from "effect"

export type ComponentsChangingMonitor =
	| { readonly componentId: StatusPageComponentId }
	| { readonly monitorId: UptimeMonitorId }

/**
 * Copies the past days of the components' bars off their current monitor, before it is replaced or
 * deleted: the next one counts from today. A draft page was never read, so it keeps nothing.
 */
export const keepComponentHistory = (
	db: MapleDb,
	orgId: OrgId,
	target: ComponentsChangingMonitor,
	now: number,
) => {
	const today = utcDay(now)
	const matches =
		"componentId" in target
			? Orm.sql`c.id = ${target.componentId}::text`
			: Orm.sql`c.monitor_id = ${target.monitorId}::text`
	return db
		.execute(Orm.sql`
			INSERT INTO status_page_component_daily (component_id, day, org_id, checks, failures, down_checks)
			SELECT c.id, d.day, c.org_id, d.checks, d.failures, d.down_checks
			FROM status_page_components c
			JOIN status_pages p ON p.id = c.page_id AND p.org_id = c.org_id
			JOIN uptime_monitor_daily d ON d.monitor_id = c.monitor_id AND d.org_id = c.org_id
			WHERE c.org_id = ${orgId}::text AND ${matches} AND p.draft = false
				AND d.day < ${today}::text
				AND (c.monitor_since_day IS NULL OR d.day >= c.monitor_since_day)
			ON CONFLICT DO NOTHING`)
		.pipe(
			Effect.andThen(
				// A component that never had a monitor shows all of its first one's history.
				db.execute(Orm.sql`
					UPDATE status_page_components c SET monitor_since_day = ${today}::text
					FROM status_pages p
					WHERE p.id = c.page_id AND p.org_id = c.org_id AND p.draft = false
						AND c.org_id = ${orgId}::text AND ${matches}
						AND (c.monitor_id IS NOT NULL OR c.monitor_since_day IS NOT NULL)`),
			),
		)
}
