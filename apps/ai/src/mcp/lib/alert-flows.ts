import {
	type AlertFlowBacktestResult,
	type AlertFlowDocument,
	AlertFlowInvalidError,
	type AlertFlowIssue,
	type AlertFlowRunDocument,
	AlertFlowsDisabledError,
	type SelfDescribingHttpError,
} from "@maple/domain/http"
import { encodePublicId, PublicIdPrefixes, V2AlertFlowGraph } from "@maple/domain/http/v2"
import type { AlertFlowRow, AlertFlowRunRow, BacktestAlertFlowOutput } from "@maple/domain/mcp-outputs"
import { Array as Arr, Schema } from "effect"
import { McpInvalidInputError, McpUnavailableError } from "../tools/types"
import { stringifyJsonPretty } from "./json"
import { type McpHttpError, toMcpHttpError } from "./map-http-error"
import { doc, type DocBlock } from "./tool-doc"

/** The graph DSL, taught once and published on every tool that takes a graph. */
export const ALERT_FLOW_GRAPH_DSL =
	"An alert flow graph as JSON: {nodes, edges}. Node ids: lowercase letters, digits and _, starting with a letter. " +
	"Kinds and fields: signal {rule_id} starts a run when that alert rule breaches (after its own hysteresis); " +
	"correlate {mode: all|any|sequence, within_minutes, match_groups_on: [labels]} joins two or more signal nodes; " +
	"gate {conditions: [{type: deploy, service_name (null = any), within_minutes} | {type: maintenance} | {type: silence} | " +
	"{type: schedule, time_zone, days: [0-6, 0 = Sunday], start_hour, end_hour, suppress_inside} | {type: condition, condition}]} suppresses when any holds; " +
	"wait {minutes, recheck}; gather {items: [{type: top_failing_routes|recent_deploys|error_traces, limit} | {type: recent_logs, limit, min_severity: warn|error}]}; " +
	"investigate {timeout_minutes 1-30, instructions?, classify?: {question, choices: [ids]}} runs one investigation; " +
	"branch {paths: [{id, label?, when: [conditions, all must hold]}]} takes the first matching path; " +
	"notify {destination_ids, severity: warning|critical}; page {escalation_chain_id, severity}; " +
	"status_page {status_page_id, component_id, status: degraded|down}; " +
	"incident_event {event: {type: unacknowledged, after_minutes} | {type: resolved} | {type: repeated, count, within_minutes}} starts a path off the run's incident; " +
	"end {outcome: suppressed|recovered|done}. " +
	"Output ports: correlate met|not_met, gate pass|suppressed, wait holds|recovered (out without recheck), investigate diagnosis|timeout, " +
	"branch one per path id plus otherwise, end none, every other kind out. " +
	'Edges: {from: "<node_id>.<port>", to: "<node_id>"}; a bare node id means its out port. signal and incident_event nodes take no input. ' +
	"A node runs at most once per run, so two edges into one node merge. No loops. The first notify/page/status_page reached opens the run's one incident. " +
	"A condition is {field, op: eq|neq|gt|gte|lt|lte|in|contains, value}; fields: trigger.value, trigger.severity, trigger.group_key, signal.<node_id>.value, " +
	"group.<label>, diagnosis.confidence|severity|status|classification|headline|suspected_cause, gather.<node_id>.count. " +
	"Ids take REST ids (alrt_, dest_, esc_) or UUIDs."

/** The mockup flow, as an agent would send it. */
export const ALERT_FLOW_EXAMPLE =
	'Example: {"nodes":[{"id":"errors","kind":"signal","rule_id":"alrt_…"},{"id":"latency","kind":"signal","rule_id":"alrt_…"},' +
	'{"id":"both","kind":"correlate","mode":"all","within_minutes":10,"match_groups_on":[]},' +
	'{"id":"no_deploy","kind":"gate","conditions":[{"type":"deploy","service_name":"checkout","within_minutes":15}]},' +
	'{"id":"confirm","kind":"wait","minutes":3,"recheck":true},' +
	'{"id":"inv","kind":"investigate","timeout_minutes":5,"classify":{"question":"Where is the fault?","choices":["upstream_provider","our_code"]}},' +
	'{"id":"route","kind":"branch","paths":[{"id":"upstream","when":[{"field":"diagnosis.classification","op":"eq","value":"upstream_provider"}]}]},' +
	'{"id":"tell_payments","kind":"notify","destination_ids":["dest_…"],"severity":"warning"},' +
	'{"id":"page","kind":"page","escalation_chain_id":"esc_…","severity":"critical"},' +
	'{"id":"unacked","kind":"incident_event","event":{"type":"unacknowledged","after_minutes":15}},' +
	'{"id":"page_leads","kind":"page","escalation_chain_id":"esc_…","severity":"critical"}],' +
	'"edges":[{"from":"errors","to":"both"},{"from":"latency","to":"both"},{"from":"both.met","to":"no_deploy"},' +
	'{"from":"no_deploy.pass","to":"confirm"},{"from":"confirm.holds","to":"inv"},{"from":"inv.diagnosis","to":"route"},' +
	'{"from":"inv.timeout","to":"page"},{"from":"route.upstream","to":"tell_payments"},{"from":"route.otherwise","to":"page"},' +
	'{"from":"unacked","to":"page_leads"}]}'

const encodeGraph = Schema.encodeSync(V2AlertFlowGraph)

export const flowPublicId = (id: string): string => encodePublicId(PublicIdPrefixes.alertFlow, id)

export const toAlertFlowRow = (flow: AlertFlowDocument): typeof AlertFlowRow.Type => ({
	id: flow.id,
	publicId: flowPublicId(flow.id),
	name: flow.name,
	description: flow.description,
	enabled: flow.enabled,
	mode: flow.mode,
	version: flow.version,
	graph: flow.graph,
	ruleIds: flow.ruleIds,
	summary: flow.summary,
	warnings: flow.warnings,
	createdAt: flow.createdAt,
	updatedAt: flow.updatedAt,
})

export const toAlertFlowRunRow = (run: AlertFlowRunDocument): typeof AlertFlowRunRow.Type => ({
	id: run.id,
	publicId: encodePublicId(PublicIdPrefixes.alertFlowRun, run.id),
	flowId: run.flowId,
	version: run.version,
	mode: run.mode,
	status: run.status,
	groupKey: run.groupKey,
	triggerRuleId: run.triggerRuleId,
	triggerNodeId: run.triggerNodeId,
	incidentId: run.incidentId,
	investigationId: run.investigationId,
	waiting: run.waiting,
	steps: Arr.map(run.steps, (step) => ({
		nodeId: step.nodeId,
		port: step.port,
		outcome: step.outcome,
		detail: step.detail,
		startedAt: step.startedAt,
		endedAt: step.endedAt,
	})),
	context: run.context,
	startedAt: run.startedAt,
	endedAt: run.endedAt,
})

export const toBacktestOutput = (result: AlertFlowBacktestResult): typeof BacktestAlertFlowOutput.Type => ({
	days: result.days,
	runs: result.runs,
	incidentsOpened: result.incidentsOpened,
	ruleIncidents: result.ruleIncidents,
	nodes: result.nodes,
	edges: result.edges,
	stopped: result.stopped,
	notes: result.notes,
})

export const issueLine = (issue: AlertFlowIssue): string =>
	`${issue.node_id ?? "(graph)"}: ${issue.message} [${issue.code}]`

/** The flow as the model reads it back: sentences, warnings, then the graph to edit. */
export const flowBlocks = (flow: typeof AlertFlowRow.Type): ReadonlyArray<DocBlock> => [
	doc.fields([
		["Flow", `${flow.name} (${flow.publicId})`],
		["Mode", flow.mode],
		["Enabled", flow.enabled ? "yes" : "no"],
		["Version", flow.version],
	]),
	doc.heading("Summary"),
	doc.code("text", flow.summary),
	...(Arr.isReadonlyArrayNonEmpty(flow.warnings)
		? [doc.heading("Warnings"), doc.list(Arr.map(flow.warnings, issueLine))]
		: []),
	doc.heading("Graph"),
	doc.code("json", stringifyJsonPretty(encodeGraph(flow.graph)) ?? "{}"),
]

/** Every issue on its own line, so an agent fixes them all in one pass. */
export const invalidFlow = (issues: ReadonlyArray<AlertFlowIssue>, tool: string) =>
	new McpInvalidInputError({
		message: `The flow has ${issues.length} problem${issues.length === 1 ? "" : "s"}; fix every one, then call ${tool} again:\n${Arr.join(
			Arr.map(issues, (issue) => `- ${issueLine(issue)}`),
			"\n",
		)}`,
		parameter: "graph",
	})

/**
 * A flow service failure as a typed MCP error: the rollout flag as unavailable, an invalid graph
 * as invalid input listing every issue, anything else by its public HTTP category.
 */
export const toFlowMcpError =
	(tool: string) =>
	(error: SelfDescribingHttpError): McpHttpError => {
		if (Schema.is(AlertFlowsDisabledError)(error))
			return new McpUnavailableError({
				message: `${tool} needs alert flows, which are not enabled for this organization.`,
				capability: "alert_flows",
			})
		if (Schema.is(AlertFlowInvalidError)(error)) return invalidFlow(error.issues, tool)
		return toMcpHttpError(tool)(error)
	}
