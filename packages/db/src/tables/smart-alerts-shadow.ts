import * as PG from "@maple-dev/effect-orm/postgres"
import { OrgId } from "@maple/primitives"

/** How far the Smart Alerts shadow worker has scored an org, as it last reported. One row per org. */
export const SmartAlertsShadowState = PG.table("smart_alerts_shadow_state", {
	columns: {
		orgId: PG.column(PG.brand(PG.text, OrgId), { name: "org_id" }),
		/** End of the last minute the worker scored. */
		processedThrough: PG.column(PG.timestamptzMillis, { name: "processed_through" }),
		/** Minutes of history the worker holds; it decides nothing until it has enough. */
		warmupMinutes: PG.column(PG.int4, { name: "warmup_minutes" }),
		version: PG.text,
		reportedAt: PG.column(PG.timestamptzMillis, { name: "reported_at" }),
	},
	primaryKey: ["orgId"],
	tenantColumn: "orgId",
})

export type SmartAlertsShadowStateRow = PG.SelectRowOf<typeof SmartAlertsShadowState>

/**
 * What the shadow worker would have done in a minute: nothing here notifies anyone. The key is the
 * whole decision, so a report sent twice stores once.
 */
export const SmartAlertsShadowDecisions = PG.table("smart_alerts_shadow_decisions", {
	columns: {
		orgId: PG.column(PG.brand(PG.text, OrgId), { name: "org_id" }),
		minute: PG.timestamptzMillis,
		/** `page`, `update`, `warn`, `held`, `database_review`, `recurrence_review`, `diagnostic`. */
		decision: PG.text,
		service: PG.text,
		reason: PG.text,
		version: PG.text,
		recordedAt: PG.column(PG.timestamptzMillis, { name: "recorded_at" }),
	},
	primaryKey: {
		columns: ["orgId", "minute", "decision", "service", "reason"],
		name: "smart_alerts_shadow_decisions_pk",
	},
	tenantColumn: "orgId",
})

export type SmartAlertsShadowDecisionRow = PG.SelectRowOf<typeof SmartAlertsShadowDecisions>
