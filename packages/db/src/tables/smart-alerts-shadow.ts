import * as PG from "@maple-dev/effect-orm/postgres"
import { SmartAlertsEvidence } from "@maple/domain/smart-alerts-shadow"
import { AlertDestinationId, OrgId } from "@maple/primitives"
import { Schema } from "effect"

const DestinationIds = Schema.Array(AlertDestinationId)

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
 * What the worker decided in a minute. The key is the whole decision, so a report sent twice stores
 * once. Only a row with `notifiedAt` reached a destination.
 */
export const SmartAlertsShadowDecisions = PG.table("smart_alerts_shadow_decisions", {
	columns: {
		orgId: PG.column(PG.brand(PG.text, OrgId), { name: "org_id" }),
		minute: PG.timestamptzMillis,
		/** `page`, `update`, `warn`, `held`, `database_review`, `recurrence_review`, `diagnostic`. */
		decision: PG.text,
		service: PG.text,
		reason: PG.text,
		/** What the worker measured when it decided; null from a worker that sends none. */
		evidenceJson: PG.column(PG.nullable(PG.jsonb(SmartAlertsEvidence)), { name: "evidence_json" }),
		version: PG.text,
		recordedAt: PG.column(PG.timestamptzMillis, { name: "recorded_at" }),
		/** When a destination of the org first took it; null while unsent. */
		notifiedAt: PG.column(PG.nullable(PG.timestamptzMillis), { name: "notified_at" }),
		/** When a send pass last took it, so two passes never send the same decision at once. */
		notifyClaimedAt: PG.column(PG.nullable(PG.timestamptzMillis), { name: "notify_claimed_at" }),
	},
	primaryKey: {
		columns: ["orgId", "minute", "decision", "service", "reason"],
		name: "smart_alerts_shadow_decisions_pk",
	},
	tenantColumn: "orgId",
})

export type SmartAlertsShadowDecisionRow = PG.SelectRowOf<typeof SmartAlertsShadowDecisions>

/** Where an org's Smart Alerts decisions are sent. One row per org; no row sends nothing. */
export const SmartAlertsSettings = PG.table("smart_alerts_settings", {
	columns: {
		orgId: PG.column(PG.brand(PG.text, OrgId), { name: "org_id" }),
		/** Destinations for a page and its updates. */
		pageDestinationIdsJson: PG.column(PG.jsonb(DestinationIds), { name: "page_destination_ids_json" }),
		/** Destinations for a warning that does not page. */
		warningDestinationIdsJson: PG.column(PG.jsonb(DestinationIds), {
			name: "warning_destination_ids_json",
		}),
		updatedAt: PG.column(PG.timestamptzMillis, { name: "updated_at" }),
		updatedBy: PG.column(PG.text, { name: "updated_by" }),
	},
	primaryKey: ["orgId"],
	tenantColumn: "orgId",
})

export type SmartAlertsSettingsRow = PG.SelectRowOf<typeof SmartAlertsSettings>
