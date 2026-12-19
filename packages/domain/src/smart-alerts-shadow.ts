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

/** The unit of an evidence value: `ms` a duration, `ratio` a share from 0 to 1, `per_minute` a rate. */
export const SmartAlertsEvidenceUnit = Schema.Literals(["ms", "ratio", "count", "per_minute"])
export type SmartAlertsEvidenceUnit = typeof SmartAlertsEvidenceUnit.Type

const finite = Schema.Number.check(Schema.isFinite())

/**
 * What the worker measured when it decided, so a notification says how far off the service was
 * instead of only naming the reason. The metric, its value and its unit are required.
 */
export const SmartAlertsEvidence = Schema.Struct({
	/** What was measured, e.g. `p95 latency` or `error rate`. */
	metric: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(60)),
	value: finite,
	unit: SmartAlertsEvidenceUnit,
	/** What the worker expected for this service at this time. */
	baseline: Schema.optionalKey(finite),
	/** Minutes the value was measured over. */
	windowMinutes: Schema.optionalKey(
		Schema.Number.check(
			Schema.isInt(),
			Schema.isGreaterThanOrEqualTo(1),
			Schema.isLessThanOrEqualTo(1440),
		),
	),
	/** Candidate signal before the warning policy applied a hold. */
	signal: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[a-z0-9_]{1,60}$/))),
	sampleCount: Schema.optionalKey(Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(1))),
	/** The span or endpoint that moved most, e.g. `GET /sync`. */
	target: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200))),
})
export type SmartAlertsEvidence = typeof SmartAlertsEvidence.Type
