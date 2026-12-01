import { ChartEnvFields } from "@maple/views/charts/chart-env"
import { AlertDeliveryEventDocument } from "@maple/domain/http"
import {
	V2AlertIncidentEscalation,
	V2AlertIncidentEvent,
	V2AlertSilence,
	V2AnomalyIncident,
	V2AnomalyIncidentTimeseries,
	V2Investigation,
	V2Slo,
	V2UptimeMonitor,
} from "@maple/domain/http/v2"
import {
	AlertIncidentRowSchema,
	AlertRuleRowSchema,
	AlertRuleStateRowSchema,
} from "@maple/web-data/collections/alerts"
import { Schema } from "effect"
import * as Policy from "@maple/domain/policy"
import * as Chart from "@maple/views/charts/chart"
import * as Dialog from "@maple/views/ui/dialog"
import { KeyedSchema } from "@maple/views/data/keyed"
import { LoadFailure } from "@maple/views/data/load-failure"
import { CheckSummary } from "../shared/check-summary"
import { PreviewSlot } from "../shared/preview"
import * as SilenceDialog from "../silence-dialog/dialog"
import { LiveRows } from "../../kit/load-schemas"

export const RESOLVE_DIALOG_ID = "alert-incident-resolve"

export const Model = Schema.Struct({
	incidentId: Schema.String,
	/** The org has alert flows: a flow's incident links to its flow and run only then. */
	hasAlertFlows: Schema.Boolean,
	/** The wall clock to the minute, read when the incident first arrives. */
	nowMs: Schema.NullOr(Schema.Number),
	incidents: LiveRows(AlertIncidentRowSchema),
	rules: LiveRows(AlertRuleRowSchema),
	states: LiveRows(AlertRuleStateRowSchema),
	preview: PreviewSlot,
	/** What the evaluator recorded over the range: the chart's line when the query cannot be replayed. */
	checks: KeyedSchema(CheckSummary, LoadFailure),
	deliveries: KeyedSchema(Schema.Array(AlertDeliveryEventDocument), LoadFailure),
	investigation: KeyedSchema(Schema.NullOr(V2Investigation), LoadFailure),
	/** The incident's latest escalation run (`alertIncidents.retrieve`), re-read as the incident changes. */
	escalation: KeyedSchema(Schema.NullOr(V2AlertIncidentEscalation), LoadFailure),
	/** Acknowledgement history, refetched whenever the incident's acknowledgement changes. */
	activity: KeyedSchema(Schema.Array(V2AlertIncidentEvent), LoadFailure),
	isUpdatingAcknowledgement: Schema.Boolean,
	/** Asks before a resolve by hand: it sends the all-clear to everyone the incident notified. */
	resolveDialog: Dialog.Model,
	isResolving: Schema.Boolean,
	/** An SLO incident's link to its SLO: `slos.list`, read only for one. */
	slos: KeyedSchema(Schema.Array(V2Slo), LoadFailure),
	/** An uptime incident's link to its monitor: `uptimeMonitors.list`, read only for one. */
	monitors: KeyedSchema(Schema.Array(V2UptimeMonitor), LoadFailure),
	/** An anomaly rule's incident: the detector's anomaly and its signal, read only for one. */
	anomaly: KeyedSchema(V2AnomalyIncident, LoadFailure),
	anomalyTimeseries: KeyedSchema(V2AnomalyIncidentTimeseries, LoadFailure),
	anomalyChart: Chart.Model,
	/** The create request is running, so repeat clicks cannot start duplicates. */
	isStartingInvestigation: Schema.Boolean,
	chart: Chart.Model,
	...ChartEnvFields,
	/** `alertSilences.list`: which silence, if any, holds back this incident's notifications. */
	silences: KeyedSchema(Schema.Array(V2AlertSilence), LoadFailure),
	silenceDialog: SilenceDialog.Model,
	/** What the session may do (`Policy.grantsOf`); none until it answers, so Silence stays hidden. */
	grants: Schema.Array(Policy.PermissionName),
	/** The clock as read, not floored: a silence created this minute is already in force. */
	clockMs: Schema.NullOr(Schema.Number),
})
export type Model = typeof Model.Type
