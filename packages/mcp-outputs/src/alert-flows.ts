import { Schema } from "effect"
import { AlertFlowMode, AlertFlowRunStatus, AlertFlowStepOutcome } from "@maple/domain/alert-flows"
import { AlertFlowIssue } from "@maple/domain/http/alert-flows"
import { V2AlertFlowGraph } from "@maple/domain/http/v2/alert-flows"

const NullableString = Schema.NullOr(Schema.String)

/** A flow as the tools return it. `graph` carries REST ids (`alrt_…`), ready to send back. */
export const AlertFlowRow = Schema.Struct({
	id: Schema.String,
	/** The same flow's id in the REST API (`aflow_…`). */
	publicId: Schema.String,
	name: Schema.String,
	description: NullableString,
	enabled: Schema.Boolean,
	mode: AlertFlowMode,
	version: Schema.Number,
	graph: V2AlertFlowGraph,
	ruleIds: Schema.Array(Schema.String),
	/** The graph as indented sentences, one node per line. */
	summary: Schema.String,
	warnings: Schema.Array(AlertFlowIssue),
	createdAt: Schema.String,
	updatedAt: Schema.String,
})

export const AlertFlowListRow = Schema.Struct({
	id: Schema.String,
	publicId: Schema.String,
	name: Schema.String,
	enabled: Schema.Boolean,
	mode: AlertFlowMode,
	version: Schema.Number,
	nodeCount: Schema.Number,
	ruleIds: Schema.Array(Schema.String),
	warningCount: Schema.Number,
	updatedAt: Schema.String,
})

export const ListAlertFlowsOutput = Schema.Struct({
	flows: Schema.Array(AlertFlowListRow),
	total: Schema.Number,
})

export const GetAlertFlowOutput = Schema.Struct({ flow: AlertFlowRow })

export const ValidateAlertFlowOutput = Schema.Struct({
	valid: Schema.Boolean,
	/** Every problem that would refuse a save, each naming its node. */
	issues: Schema.Array(AlertFlowIssue),
	warnings: Schema.Array(AlertFlowIssue),
	summary: Schema.String,
})

export const UpsertAlertFlowOutput = Schema.Struct({
	flow: AlertFlowRow,
	/** False when an existing flow was updated. */
	created: Schema.Boolean,
	/** Set when the flow was built from an existing rule (`from_rule_id`). */
	fromRuleId: Schema.optionalKey(Schema.String),
})

export const BacktestAlertFlowOutput = Schema.Struct({
	days: Schema.Number,
	runs: Schema.Number,
	incidentsOpened: Schema.Number,
	/** Incidents the signal rules would have opened on their own. */
	ruleIncidents: Schema.Number,
	nodes: Schema.Array(Schema.Struct({ nodeId: Schema.String, reached: Schema.Number })),
	edges: Schema.Array(Schema.Struct({ from: Schema.String, to: Schema.String, count: Schema.Number })),
	stopped: Schema.Array(
		Schema.Struct({ nodeId: Schema.String, port: Schema.String, count: Schema.Number }),
	),
	notes: Schema.Array(Schema.String),
})

export const AlertFlowRunStepRow = Schema.Struct({
	nodeId: Schema.String,
	/** The output taken, or null while the node waits. */
	port: NullableString,
	outcome: AlertFlowStepOutcome,
	detail: NullableString,
	startedAt: Schema.String,
	endedAt: NullableString,
})

export const AlertFlowRunRow = Schema.Struct({
	id: Schema.String,
	/** The same run's id in the REST API (`afrun_…`). */
	publicId: Schema.String,
	flowId: Schema.String,
	version: Schema.Number,
	mode: AlertFlowMode,
	status: AlertFlowRunStatus,
	groupKey: Schema.String,
	triggerRuleId: Schema.String,
	triggerNodeId: Schema.String,
	incidentId: NullableString,
	investigationId: NullableString,
	waiting: Schema.Array(Schema.Struct({ nodeId: Schema.String, wakeAt: Schema.String })),
	steps: Schema.Array(AlertFlowRunStepRow),
	/** What branches read: trigger values, signal values, gathered counts, the diagnosis. */
	context: Schema.Record(Schema.String, Schema.Unknown),
	startedAt: Schema.String,
	endedAt: NullableString,
})

export const ListAlertFlowRunsOutput = Schema.Struct({
	flowId: Schema.String,
	runs: Schema.Array(AlertFlowRunRow),
	/** Runs on this page, not every run the flow has had. */
	total: Schema.Number,
	/** Where this page starts: an empty page past 0 does not say whether the flow has run. */
	offset: Schema.Number,
	/** The offset that reads the next, older page; null on the last page. */
	nextOffset: Schema.NullOr(Schema.Number),
})

export const GetAlertFlowRunOutput = Schema.Struct({ run: AlertFlowRunRow })
