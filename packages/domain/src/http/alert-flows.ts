import {
	AlertFlowId,
	AlertFlowRunId,
	AlertIncidentId,
	AlertRuleId,
	InvestigationId,
	IsoDateTimeString,
} from "@maple/primitives"
import { Schema } from "effect"
import {
	AlertFlowGraph,
	AlertFlowMode,
	AlertFlowNodeId,
	AlertFlowRunStatus,
	AlertFlowStepOutcome,
} from "../alert-flows"
import { HttpTaggedError } from "./error-policy"

export * from "../alert-flows"

export const AlertFlowName = Schema.String.check(
	Schema.isMinLength(1),
	Schema.isTrimmed(),
	Schema.isMaxLength(120),
)
export const AlertFlowDescription = Schema.String.check(Schema.isMaxLength(1000))

/** One structural or referential problem with a graph; `node_id` points at the node to fix. */
export const AlertFlowIssue = Schema.Struct({
	code: Schema.String,
	message: Schema.String,
	node_id: Schema.NullOr(Schema.String),
}).annotate({ identifier: "@maple/AlertFlowIssue", title: "Alert Flow Issue" })
export type AlertFlowIssue = typeof AlertFlowIssue.Type

export class AlertFlowDocument extends Schema.Class<AlertFlowDocument>("AlertFlowDocument")({
	id: AlertFlowId,
	name: Schema.String,
	description: Schema.NullOr(Schema.String),
	enabled: Schema.Boolean,
	mode: AlertFlowMode,
	version: Schema.Number,
	graph: AlertFlowGraph,
	ruleIds: Schema.Array(AlertRuleId),
	/** The graph as indented sentences (`summarizeFlow`). */
	summary: Schema.String,
	/** Non-blocking findings: unwired outputs, no action. */
	warnings: Schema.Array(AlertFlowIssue),
	createdAt: IsoDateTimeString,
	updatedAt: IsoDateTimeString,
	createdBy: Schema.String,
	updatedBy: Schema.String,
	/** The flow's latest run, so a list shows how each flow last went without a read per flow. */
	lastRun: Schema.NullOr(
		Schema.Struct({ id: AlertFlowRunId, status: AlertFlowRunStatus, startedAt: IsoDateTimeString }),
	),
}) {}

export class AlertFlowUpsertRequest extends Schema.Class<AlertFlowUpsertRequest>("AlertFlowUpsertRequest")({
	name: AlertFlowName,
	description: Schema.optionalKey(Schema.NullOr(AlertFlowDescription)),
	enabled: Schema.optionalKey(Schema.Boolean),
	mode: Schema.optionalKey(AlertFlowMode),
	graph: AlertFlowGraph,
}) {}

export class AlertFlowPatchRequest extends Schema.Class<AlertFlowPatchRequest>("AlertFlowPatchRequest")({
	name: Schema.optionalKey(AlertFlowName),
	description: Schema.optionalKey(Schema.NullOr(AlertFlowDescription)),
	enabled: Schema.optionalKey(Schema.Boolean),
	mode: Schema.optionalKey(AlertFlowMode),
	graph: Schema.optionalKey(AlertFlowGraph),
}) {}

export class AlertFlowValidationResult extends Schema.Class<AlertFlowValidationResult>(
	"AlertFlowValidationResult",
)({
	valid: Schema.Boolean,
	issues: Schema.Array(AlertFlowIssue),
	warnings: Schema.Array(AlertFlowIssue),
	summary: Schema.String,
}) {}

export class AlertFlowRunStepDocument extends Schema.Class<AlertFlowRunStepDocument>(
	"AlertFlowRunStepDocument",
)({
	nodeId: AlertFlowNodeId,
	port: Schema.NullOr(Schema.String),
	outcome: AlertFlowStepOutcome,
	detail: Schema.NullOr(Schema.String),
	output: Schema.NullOr(Schema.Record(Schema.String, Schema.Unknown)),
	startedAt: IsoDateTimeString,
	endedAt: Schema.NullOr(IsoDateTimeString),
}) {}

export class AlertFlowRunDocument extends Schema.Class<AlertFlowRunDocument>("AlertFlowRunDocument")({
	id: AlertFlowRunId,
	flowId: AlertFlowId,
	version: Schema.Number,
	mode: AlertFlowMode,
	status: AlertFlowRunStatus,
	groupKey: Schema.String,
	triggerRuleId: AlertRuleId,
	triggerNodeId: Schema.String,
	incidentId: Schema.NullOr(AlertIncidentId),
	investigationId: Schema.NullOr(InvestigationId),
	/** Nodes holding a token, with when they wake. */
	waiting: Schema.Array(Schema.Struct({ nodeId: Schema.String, wakeAt: IsoDateTimeString })),
	context: Schema.Record(Schema.String, Schema.Unknown),
	steps: Schema.Array(AlertFlowRunStepDocument),
	startedAt: IsoDateTimeString,
	endedAt: Schema.NullOr(IsoDateTimeString),
}) {}

export class AlertFlowNotFoundError extends HttpTaggedError<AlertFlowNotFoundError>()(
	"@maple/http/errors/AlertFlowNotFoundError",
	{ message: Schema.String, flowId: AlertFlowId },
	{
		status: 404,
		code: "alert_flow_not_found",
		title: "Alert flow not found",
		message: "No such alert flow.",
		param: "id",
		retry: "never",
		recovery: "none",
		exposure: "redacted",
	},
) {}

export class AlertFlowRunNotFoundError extends HttpTaggedError<AlertFlowRunNotFoundError>()(
	"@maple/http/errors/AlertFlowRunNotFoundError",
	{ message: Schema.String, runId: AlertFlowRunId },
	{
		status: 404,
		code: "alert_flow_run_not_found",
		title: "Alert flow run not found",
		message: "No such alert flow run.",
		param: "run_id",
		retry: "never",
		recovery: "none",
		exposure: "redacted",
	},
) {}

/** The graph has structural or referential problems; every one is listed so all can be fixed at once. */
export class AlertFlowInvalidError extends HttpTaggedError<AlertFlowInvalidError>()(
	"@maple/http/errors/AlertFlowInvalidError",
	{ message: Schema.String, issues: Schema.Array(AlertFlowIssue) },
	{
		status: 400,
		code: "alert_flow_invalid",
		title: "Invalid alert flow",
		retry: "never",
		recovery: "fix_request",
		exposure: "public_message",
	},
) {}

/** Alert flows are behind a rollout flag for the organization. */
export class AlertFlowsDisabledError extends HttpTaggedError<AlertFlowsDisabledError>()(
	"@maple/http/errors/AlertFlowsDisabledError",
	{ message: Schema.String },
	{
		status: 403,
		code: "alert_flows_disabled",
		title: "Alert flows are not enabled",
		message: "Alert flows are not enabled for this organization yet.",
		retry: "never",
		recovery: "none",
		exposure: "public_message",
	},
) {}

/** What a flow would have done over past checks; see `AlertFlowBacktestService`. */
export class AlertFlowBacktestResult extends Schema.Class<AlertFlowBacktestResult>("AlertFlowBacktestResult")(
	{
		days: Schema.Number,
		/** Runs started: trigger breach episodes, one per group at a time. */
		runs: Schema.Number,
		/** Runs that reached a notify, page or status page node. */
		incidentsOpened: Schema.Number,
		/** Incidents the signal rules would open on their own, one per breach episode per group. */
		ruleIncidents: Schema.Number,
		nodes: Schema.Array(Schema.Struct({ nodeId: Schema.String, reached: Schema.Number })),
		edges: Schema.Array(Schema.Struct({ from: Schema.String, to: Schema.String, count: Schema.Number })),
		/** Where runs that never acted stopped: a port leading nowhere, or an end node with its outcome. */
		stopped: Schema.Array(
			Schema.Struct({ nodeId: Schema.String, port: Schema.String, count: Schema.Number }),
		),
		/** What could not be simulated. */
		notes: Schema.Array(Schema.String),
	},
) {}
