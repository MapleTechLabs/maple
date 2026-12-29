// Stored shapes shared by the HTTP contract (`./http/alerts.ts`) and the Postgres tables.

import { Schema } from "effect"

export const AlertSeverity = Schema.Literals(["warning", "critical"]).annotate({
	identifier: "@maple/AlertSeverity",
	title: "Alert Severity",
})
export type AlertSeverity = typeof AlertSeverity.Type

/** Facts about what an incident is about, for rules whose group key does not say (anomaly and Maple AI Alerts). */
export const AlertIncidentLabels = Schema.Struct({
	service: Schema.optionalKey(Schema.String),
	environment: Schema.optionalKey(Schema.String),
	reason: Schema.optionalKey(Schema.String),
})
export type AlertIncidentLabels = typeof AlertIncidentLabels.Type

/**
 * `silenced`: written while an alert silence matched, never sent. `skipped`: the destination was
 * asked and deliberately sent nothing (a switch is off, or it does not take that event).
 */
export const AlertDeliveryStatus = Schema.Literals([
	"queued",
	"processing",
	"success",
	"failed",
	"silenced",
	"skipped",
]).annotate({
	identifier: "@maple/AlertDeliveryStatus",
	title: "Alert Delivery Status",
})
export type AlertDeliveryStatus = typeof AlertDeliveryStatus.Type

/** Where a page to a person stands: queued, out, refused, or dropped because the incident moved on. */
export const AlertIncidentPageStatus = Schema.Literals([
	"queued",
	"sending",
	"sent",
	"failed",
	"skipped",
]).annotate({
	identifier: "@maple/AlertIncidentPageStatus",
	title: "Alert Incident Page Status",
})
export type AlertIncidentPageStatus = typeof AlertIncidentPageStatus.Type
