/**
 * Durable deferreds, workflow schemas, and internal activity result schemas for `AlertFlowWorkflow`.
 */
import { AlertFlowId, AlertFlowRunId, AlertRuleId, OrgId } from "@maple/domain/http"
import { InvestigationId } from "@maple/primitives"
import { Schema } from "effect"
import { DurableDeferred, Workflow } from "effect/workflow"

// ---- Durable deferred definitions (shared with external producers) -----------------------------

export const IncidentResolvedPayload = Schema.Struct({
	resolvedAtMs: Schema.Number,
})

/** Completed when the run's incident resolves (by trigger recovery or by hand). */
export const IncidentResolvedDeferred = DurableDeferred.make("incident:resolved", {
	success: IncidentResolvedPayload,
})

/** Completed when the triggering signal's breach episode ends (`closeSignalEpisode`). */
export const TriggerEndedDeferred = DurableDeferred.make("trigger:ended", {
	// `note`: why it ended, when that was not the signal coming back within its threshold.
	success: Schema.Struct({ endedAtMs: Schema.Number, note: Schema.optionalKey(Schema.String) }),
})

/** Completed when a person acknowledges the run's incident. */
export const IncidentAcknowledgedDeferred = DurableDeferred.make("incident:acknowledged", {
	success: Schema.Struct({ acknowledgedAtMs: Schema.Number }),
})

export const DiagnosisOutcomeSchema = Schema.Struct({
	status: Schema.Literals(["diagnosed", "inconclusive", "timeout"]),
	confidence: Schema.NullOr(Schema.Literals(["high", "medium", "low"])),
	severity: Schema.NullOr(Schema.String),
	classification: Schema.NullOr(Schema.String),
	headline: Schema.NullOr(Schema.String),
	suspectedCause: Schema.NullOr(Schema.String),
})

export const InvestigationDonePayload = Schema.Union([
	Schema.Struct({
		outcome: Schema.Literal("diagnosis"),
		diagnosis: DiagnosisOutcomeSchema,
	}),
	Schema.Struct({
		outcome: Schema.Literal("timeout"),
		detail: Schema.String,
	}),
])
export type InvestigationDonePayload = typeof InvestigationDonePayload.Type

export const investigationDoneDeferred = (nodeId: string) =>
	DurableDeferred.make(`investigate:${nodeId}:done`, {
		success: InvestigationDonePayload,
	})

/** Completed by `InvestigationService.submitDiagnosis` to wake an in-flight run suspending on poll. */
export const diagnosisReadyDeferred = (investigationId: string) =>
	DurableDeferred.make(`diagnosis:${investigationId}:ready`, {
		success: Schema.Struct({ submittedAtMs: Schema.Number }),
	})

export const repeatedFiredDeferred = (nodeId: string) =>
	DurableDeferred.make(`repeated:${nodeId}:fired`, {
		success: Schema.Struct({ firedAtMs: Schema.Number }),
	})

export const CorrelateOutcomePayload = Schema.Struct({
	port: Schema.Literals(["met", "not_met"]),
	signals: Schema.Record(Schema.String, Schema.Struct({ value: Schema.NullOr(Schema.Number) })),
})
export type CorrelateOutcomePayload = typeof CorrelateOutcomePayload.Type

export const correlateOutcomeDeferred = (nodeId: string) =>
	DurableDeferred.make(`correlate:${nodeId}:outcome`, {
		success: CorrelateOutcomePayload,
	})

// ---- Workflow payload, success, and activity result schemas ------------------------------------

export const FlowRunContextCodec = Schema.Struct({
	trigger: Schema.Struct({
		signalNodeId: Schema.String,
		value: Schema.NullOr(Schema.Number),
		severity: Schema.String,
		groupKey: Schema.String,
		labels: Schema.Record(Schema.String, Schema.String),
	}),
	signals: Schema.Record(Schema.String, Schema.Struct({ value: Schema.NullOr(Schema.Number) })),
	gather: Schema.Record(Schema.String, Schema.Struct({ count: Schema.Number })),
	diagnosis: Schema.NullOr(DiagnosisOutcomeSchema),
})

export const AlertFlowWorkflowPayload = Schema.Struct({
	orgId: OrgId,
	runId: AlertFlowRunId,
	flowId: AlertFlowId,
	version: Schema.Int,
	mode: Schema.Literals(["live", "shadow"]),
	groupKey: Schema.String,
	triggerRuleId: AlertRuleId,
	triggerNodeId: Schema.String,
	startedAt: Schema.Number,
	initialContext: FlowRunContextCodec,
})
export type AlertFlowWorkflowPayload = typeof AlertFlowWorkflowPayload.Type

export const AlertFlowWorkflowSuccess = Schema.Struct({
	acted: Schema.Boolean,
	incidentId: Schema.NullOr(Schema.String),
})
export type AlertFlowWorkflowSuccess = typeof AlertFlowWorkflowSuccess.Type

export const AlertFlowWorkflow = Workflow.make("AlertFlow", {
	payload: AlertFlowWorkflowPayload,
	success: AlertFlowWorkflowSuccess,
	error: Schema.Never,
	idempotencyKey: ({ runId }) => runId,
})

export const NodeActivityResultSchema = Schema.Struct({
	port: Schema.String,
	outcome: Schema.Literals(["passed", "waiting", "suppressed", "sent", "would_send", "failed"]),
	detail: Schema.NullOr(Schema.String),
	acted: Schema.Boolean,
	incidentId: Schema.NullOr(Schema.String),
	signalsDelta: Schema.optionalKey(
		Schema.Record(Schema.String, Schema.Struct({ value: Schema.NullOr(Schema.Number) })),
	),
	gatherDelta: Schema.optionalKey(Schema.Record(Schema.String, Schema.Struct({ count: Schema.Number }))),
	diagnosisDelta: Schema.optionalKey(Schema.NullOr(DiagnosisOutcomeSchema)),
})

export const AdmitResultSchema = Schema.NullOr(
	Schema.Struct({
		investigationId: InvestigationId,
		startedAtMs: Schema.Number,
	}),
)
