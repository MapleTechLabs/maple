import { Schema } from "effect"

/**
 * What the Smart Alerts worker decided for a minute. A `page`, `update` or `warn` is sent only to
 * the destinations the org chose; with none chosen it is a page it would have sent.
 */
export const SmartAlertsShadowDecisionKind = Schema.Literals([
	"page",
	"update",
	"warn",
	"held",
	"database_review",
	"recurrence_review",
	"diagnostic",
])
export type SmartAlertsShadowDecisionKind = typeof SmartAlertsShadowDecisionKind.Type

/** Minutes of history the worker needs before it decides anything. */
export const SMART_ALERTS_SHADOW_WARMUP_MINUTES = 120
