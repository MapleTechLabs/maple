import { stringifyJsonPretty } from "../lib/json"
import { AlertFlowBacktestService } from "@maple/backend-alerting/AlertFlowBacktestService"
import { AlertFlowsService, MAX_RUNS_PER_PAGE } from "@maple/backend-alerting/AlertFlowsService"
import { AlertRulesService } from "@maple/backend-alerting/AlertRulesService"
import {
	AlertFlowGraph,
	AlertFlowPatchRequest,
	AlertFlowUpsertRequest,
	type AlertRuleDocument,
} from "@maple/domain/http"
import { encodePublicId, PublicIdPrefixes, V2AlertFlowGraph } from "@maple/domain/http/v2"
import { Number as Num, Array as Arr, Effect, Option, Result, Schema } from "effect"
import {
	ALERT_FLOW_EXAMPLE,
	ALERT_FLOW_GRAPH_DSL,
	flowBlocks,
	issueLine,
	toAlertFlowRow,
	toAlertFlowRunRow,
	toBacktestOutput,
	toFlowMcpError,
} from "../lib/alert-flows"
import { toMcpHttpError } from "../lib/map-http-error"
import * as P from "../lib/params"
import { doc } from "../lib/tool-doc"
import { CurrentMcpTenant } from "../tenant"
import { McpInvalidInputError, type McpToolRegistrar } from "./types"

const graphParam = (what: string) => P.json(V2AlertFlowGraph, `${what}. ${ALERT_FLOW_GRAPH_DSL}`)
const optionalGraphParam = (what: string) =>
	P.optionalJson(V2AlertFlowGraph, `${what}. ${ALERT_FLOW_GRAPH_DSL}`)

const BACKTEST_DAYS = { default: 7, max: 14 } as const

const decodeGraph = Schema.decodeUnknownResult(AlertFlowGraph)

const shadowNote =
	"mode=shadow runs every node but records what each action would have sent instead of sending; live notifies and pages. A new flow starts in shadow."

export function registerListAlertFlowsTool(server: McpToolRegistrar) {
	server.define({
		name: "list_alert_flows",
		title: "List Alert Flows",
		description:
			"List alert flows: multi-step alerts that start when their signal rules breach, then correlate, gate, wait, investigate and branch before notifying or paging. " +
			"Open one with get_alert_flow; build one with validate_alert_flow, backtest_alert_flow and upsert_alert_flow.",
		parameters: Schema.Struct({}),
		hints: { readOnly: true },
		permission: "telemetry:read",
		phrases: ["Listing alert flows"],
		handler: Effect.fn("McpTool.listAlertFlows")(function* () {
			const tenant = yield* CurrentMcpTenant
			const flows = yield* AlertFlowsService
			const all = yield* flows
				.list(tenant.orgId)
				.pipe(Effect.mapError(toFlowMcpError("list_alert_flows")))
			yield* Effect.annotateCurrentSpan({ orgId: tenant.orgId, "result.rowCount": all.length })
			return {
				flows: Arr.map(all, (flow) => {
					const row = toAlertFlowRow(flow)
					return {
						id: row.id,
						publicId: row.publicId,
						name: row.name,
						enabled: row.enabled,
						mode: row.mode,
						version: row.version,
						nodeCount: flow.graph.nodes.length,
						ruleIds: row.ruleIds,
						warningCount: row.warnings.length,
						updatedAt: row.updatedAt,
					}
				}),
				total: all.length,
			}
		}),
		render: (output) => ({
			title: "Alert Flows",
			...(output.flows.length === 0
				? {
						empty: {
							message:
								"No alert flows yet. Build one from existing rules: list_alert_rules, then validate_alert_flow, backtest_alert_flow and upsert_alert_flow.",
						},
					}
				: undefined),
			blocks:
				output.flows.length === 0
					? []
					: [
							doc.table(
								["Flow", "ID", "Mode", "Enabled", "Version", "Nodes", "Rules", "Warnings"],
								Arr.map(output.flows, (flow) => [
									flow.name,
									flow.publicId,
									flow.mode,
									flow.enabled ? "yes" : "no",
									String(flow.version),
									String(flow.nodeCount),
									String(flow.ruleIds.length),
									String(flow.warningCount),
								]),
							),
						],
			next:
				output.flows.length === 0
					? [doc.next("list_alert_rules", {}, "the rules a flow's signal nodes start from")]
					: Arr.map(Arr.take(output.flows, 3), (flow) =>
							doc.next(
								"get_alert_flow",
								{ flow_id: flow.publicId },
								`the graph of ${flow.name}`,
							),
						),
		}),
	})
}

export function registerGetAlertFlowTool(server: McpToolRegistrar) {
	server.define({
		name: "get_alert_flow",
		title: "Get Alert Flow",
		description:
			"Read one alert flow: its sentence summary, warnings, and the graph (REST ids) to edit and send back to upsert_alert_flow.",
		parameters: Schema.Struct({ flow_id: P.resourceId("alertFlow", "The flow, from list_alert_flows") }),
		hints: { readOnly: true },
		permission: "telemetry:read",
		phrases: ["Reading an alert flow"],
		handler: Effect.fn("McpTool.getAlertFlow")(function* (params) {
			const tenant = yield* CurrentMcpTenant
			const flows = yield* AlertFlowsService
			const flowId = yield* P.decodeResourceId("alertFlow", "flow_id")(params.flow_id)
			const flow = yield* flows
				.get(tenant.orgId, flowId)
				.pipe(Effect.mapError(toFlowMcpError("get_alert_flow")))
			return { flow: toAlertFlowRow(flow) }
		}),
		render: (output) => ({
			title: `Alert Flow: ${output.flow.name}`,
			blocks: flowBlocks(output.flow),
			next: [
				doc.next("list_alert_flow_runs", { flow_id: output.flow.publicId }, "what its runs did"),
				doc.next(
					"backtest_alert_flow",
					{ flow_id: output.flow.publicId },
					"what it would have done last week",
				),
			],
		}),
	})
}

export function registerValidateAlertFlowTool(server: McpToolRegistrar) {
	server.define({
		name: "validate_alert_flow",
		title: "Validate Alert Flow",
		description: `${
			"Check an alert flow graph without saving it: structure (unknown nodes or ports, loops, unreachable nodes) and that every rule, destination, chain and status page exists. " +
			"Lists every issue with its node so all can be fixed in one pass, plus the graph as sentences. " +
			"Build a flow in this order: list_alert_rules, list_alert_destinations and list_escalation_chains for ids; validate_alert_flow; backtest_alert_flow; upsert_alert_flow. "
		}${ALERT_FLOW_EXAMPLE}`,
		parameters: Schema.Struct({ graph: graphParam("The graph to check") }),
		hints: { readOnly: true },
		permission: "telemetry:read",
		phrases: ["Validating an alert flow"],
		handler: Effect.fn("McpTool.validateAlertFlow")(function* (params) {
			const tenant = yield* CurrentMcpTenant
			const flows = yield* AlertFlowsService
			const result = yield* flows
				.validate(tenant.orgId, params.graph)
				.pipe(Effect.mapError(toFlowMcpError("validate_alert_flow")))
			yield* Effect.annotateCurrentSpan({
				orgId: tenant.orgId,
				"result.rowCount": result.issues.length,
			})
			return {
				valid: result.valid,
				issues: result.issues,
				warnings: result.warnings,
				summary: result.summary,
			}
		}),
		render: (output) => ({
			title: output.valid
				? "Alert Flow Valid"
				: `Alert Flow Invalid: ${output.issues.length} issue${output.issues.length === 1 ? "" : "s"}`,
			blocks: [
				...(Arr.isReadonlyArrayNonEmpty(output.issues)
					? [doc.heading("Issues (fix every one)"), doc.list(Arr.map(output.issues, issueLine))]
					: []),
				...(Arr.isReadonlyArrayNonEmpty(output.warnings)
					? [
							doc.heading("Warnings (saving still works)"),
							doc.list(Arr.map(output.warnings, issueLine)),
						]
					: []),
				doc.heading("Summary"),
				doc.code("text", output.summary),
			],
			notices: [
				output.valid
					? "Next: backtest_alert_flow with the same graph, then upsert_alert_flow to save it."
					: "Fix every issue above (each names its node, or (graph) for a whole-graph problem), then send the whole graph to validate_alert_flow again.",
			],
		}),
	})
}

/** A one-path flow that does what the rule does today: its signal, then its destinations and chain. */
const graphFromRule = (rule: AlertRuleDocument): Option.Option<AlertFlowGraph> => {
	const destinationIds = Arr.dedupe(Arr.flatMap(rule.thresholds, (tier) => tier.destinationIds))
	const chain = Arr.findFirst(
		Arr.reverse(rule.thresholds),
		(tier) => tier.escalationChainId !== undefined && tier.escalationChainId !== null,
	)
	const nodes = [
		{ id: "signal", kind: "signal", rule_id: rule.id },
		...(Arr.isReadonlyArrayNonEmpty(destinationIds)
			? [{ id: "notify", kind: "notify", destination_ids: destinationIds, severity: rule.severity }]
			: []),
		...Option.match(chain, {
			onNone: () => [],
			onSome: (tier) => [
				{
					id: "page",
					kind: "page",
					escalation_chain_id: tier.escalationChainId,
					severity: tier.severity,
				},
			],
		}),
	]
	if (nodes.length === 1) return Option.none()
	return Result.getSuccess(
		decodeGraph({
			nodes,
			edges: Arr.flatMap(nodes, (node) =>
				node.kind === "signal" ? [] : [{ from: "signal", to: node.id }],
			),
		}),
	)
}

/** The rule (from list_alert_rules) as a one-path flow graph, for `from_rule_id`. */
const ruleAsFlow = Effect.fn("McpTool.upsertAlertFlow.fromRule")(function* (raw: string) {
	const tenant = yield* CurrentMcpTenant
	const ruleId = yield* P.decodeResourceId("alertRule", "from_rule_id")(raw)
	const rules = yield* AlertRulesService
	const listed = yield* rules
		.listRules(tenant.orgId)
		.pipe(Effect.mapError(toMcpHttpError("upsert_alert_flow")))
	const rule = Arr.findFirst(listed.rules, (r) => r.id === ruleId)
	if (Option.isNone(rule))
		return yield* new McpInvalidInputError({
			message: `No alert rule ${raw} in this organization; list_alert_rules shows the ids.`,
			parameter: "from_rule_id",
		})
	// Two tiers route each severity to its own people, and a rule re-pages when a breach escalates
	// mid-episode; one flow graph cannot copy that silently, so the agent builds the branch itself.
	if (rule.value.thresholds.length > 1)
		return yield* new McpInvalidInputError({
			message: `Rule ${raw} has warning and critical tiers, which notify different people; from_rule_id only converts single-tier rules. Build the graph yourself: signal -> branch on trigger.severity (path "critical" when it is "critical", otherwise the warning path), each path to that tier's notify/page nodes. Note a flow run keeps the severity it opened at.`,
			parameter: "from_rule_id",
		})
	const graph = graphFromRule(rule.value)
	if (Option.isNone(graph))
		return yield* new McpInvalidInputError({
			message: `Rule ${rule.value.name} has no destinations or escalation chain to carry into a flow; pass a graph instead.`,
			parameter: "from_rule_id",
		})
	return { rule: rule.value, graph: graph.value }
})

/** A saved flow's graph, for backtesting it by id. */
const savedGraph = Effect.fn("McpTool.backtestAlertFlow.savedGraph")(function* (raw: string) {
	const tenant = yield* CurrentMcpTenant
	const flowId = yield* P.decodeResourceId("alertFlow", "flow_id")(raw)
	const flows = yield* AlertFlowsService
	const flow = yield* flows
		.get(tenant.orgId, flowId)
		.pipe(Effect.mapError(toFlowMcpError("backtest_alert_flow")))
	return flow.graph
})

export function registerUpsertAlertFlowTool(server: McpToolRegistrar) {
	server.define({
		name: "upsert_alert_flow",
		title: "Upsert Alert Flow",
		description: `${
			"Create an alert flow, or update one when flow_id is given (omitted fields stay). While a flow is enabled and live its signal rules still evaluate but open no incidents of their own: the flow decides. A shadow flow leaves them alerting. " +
			"from_rule_id upgrades an existing rule into a flow (its signal wired to its destinations and chain) to extend afterwards. " +
			`Validate and backtest first (validate_alert_flow, backtest_alert_flow). ${shadowNote} ` +
			"A graph with problems is refused with every issue listed. "
		}${ALERT_FLOW_EXAMPLE}`,
		parameters: Schema.Struct({
			flow_id: P.optionalResourceId("alertFlow", "The flow to update; omit to create one"),
			name: P.optionalText(
				"Flow name, required to create (from_rule_id defaults it to the rule's name)",
			),
			description: P.optionalText("What the flow is for, shown on the flow"),
			graph: optionalGraphParam("The whole graph; replaces the saved one and bumps the version"),
			from_rule_id: P.optionalResourceId(
				"alertRule",
				"Create the flow from this rule (from list_alert_rules) instead of a graph",
			),
			mode: P.optionalOneOf(["live", "shadow"], `Default shadow. ${shadowNote}`),
			enabled: P.optionalFlag("Whether the flow starts runs (default true)"),
		}),
		hints: { readOnly: false, destructive: false, idempotent: false },
		permission: "alerts:manage",
		phrases: ["Saving an alert flow"],
		handler: Effect.fn("McpTool.upsertAlertFlow")(function* (params) {
			const tenant = yield* CurrentMcpTenant
			const flows = yield* AlertFlowsService
			const toError = toFlowMcpError("upsert_alert_flow")

			if (
				params.from_rule_id !== undefined &&
				(params.graph !== undefined || params.flow_id !== undefined)
			)
				return yield* new McpInvalidInputError({
					message:
						"from_rule_id creates a new flow from a rule; it cannot be combined with graph or flow_id. Create it first, then edit its graph.",
					parameter: "from_rule_id",
				})

			const fromRule =
				params.from_rule_id === undefined ? undefined : yield* ruleAsFlow(params.from_rule_id)

			if (params.flow_id !== undefined) {
				const flowId = yield* P.decodeResourceId("alertFlow", "flow_id")(params.flow_id)
				const updated = yield* flows
					.update(
						tenant.orgId,
						tenant.userId,
						tenant.permissions,
						flowId,
						new AlertFlowPatchRequest({
							...Option.match(Option.fromUndefinedOr(params.name), {
								onNone: () => undefined,
								onSome: (name) => ({ name }),
							}),
							...Option.match(Option.fromUndefinedOr(params.description), {
								onNone: () => undefined,
								onSome: (description) => ({ description }),
							}),
							...Option.match(Option.fromUndefinedOr(params.enabled), {
								onNone: () => undefined,
								onSome: (enabled) => ({ enabled }),
							}),
							...Option.match(Option.fromUndefinedOr(params.mode), {
								onNone: () => undefined,
								onSome: (mode) => ({ mode }),
							}),
							...Option.match(Option.fromUndefinedOr(params.graph), {
								onNone: () => undefined,
								onSome: (graph) => ({ graph }),
							}),
						}),
					)
					.pipe(Effect.mapError(toError))
				return { flow: toAlertFlowRow(updated), created: false }
			}

			const graph = params.graph ?? fromRule?.graph
			const name = params.name ?? fromRule?.rule.name
			if (graph === undefined)
				return yield* new McpInvalidInputError({
					message:
						"Creating a flow needs graph (or from_rule_id). Pass flow_id to update an existing one.",
					parameter: "graph",
				})
			if (name === undefined)
				return yield* new McpInvalidInputError({
					message: "Creating a flow needs a name.",
					parameter: "name",
				})
			const created = yield* flows
				.create(
					tenant.orgId,
					tenant.userId,
					tenant.permissions,
					new AlertFlowUpsertRequest({
						name,
						graph,
						...Option.match(Option.fromUndefinedOr(params.description), {
							onNone: () => undefined,
							onSome: (description) => ({ description }),
						}),
						...Option.match(Option.fromUndefinedOr(params.enabled), {
							onNone: () => undefined,
							onSome: (enabled) => ({ enabled }),
						}),
						...Option.match(Option.fromUndefinedOr(params.mode), {
							onNone: () => undefined,
							onSome: (mode) => ({ mode }),
						}),
					}),
				)
				.pipe(Effect.mapError(toError))
			yield* Effect.annotateCurrentSpan({ orgId: tenant.orgId, "maple.alert_flow.mode": created.mode })
			return {
				flow: toAlertFlowRow(created),
				created: true,
				...Option.match(Option.fromUndefinedOr(fromRule), {
					onNone: () => undefined,
					onSome: (fromRule) => ({ fromRuleId: fromRule.rule.id }),
				}),
			}
		}),
		render: (output) => ({
			title: output.created ? "Alert Flow Created" : "Alert Flow Updated",
			blocks: flowBlocks(output.flow),
			next: [
				doc.next("list_alert_flow_runs", { flow_id: output.flow.publicId }, "watch its runs"),
				...(output.flow.mode === "shadow"
					? [
							doc.next(
								"upsert_alert_flow",
								{ flow_id: output.flow.publicId, mode: "live" },
								"go live once the shadow runs look right",
							),
						]
					: []),
			],
		}),
	})
}

export function registerBacktestAlertFlowTool(server: McpToolRegistrar) {
	server.define({
		name: "backtest_alert_flow",
		title: "Backtest Alert Flow",
		description:
			"Replay a graph (a draft, or a saved flow by flow_id) over the last days of its signal rules' checks. " +
			"Reports runs, incidents the flow would open against the incidents the rules open on their own, runs per node and edge, where runs stopped without acting, " +
			"and notes on what was not simulated (investigations take their diagnosis output and diagnosis branches their otherwise path; acks and silences are not replayed). No side effects.",
		parameters: Schema.Struct({
			graph: optionalGraphParam("The graph to replay; omit with flow_id"),
			flow_id: P.optionalResourceId("alertFlow", "A saved flow to replay instead of a graph"),
			days: P.limit({
				description: "Days of past checks to replay",
				...BACKTEST_DAYS,
			}),
		}),
		hints: { readOnly: true },
		permission: "telemetry:read",
		phrases: ["Backtesting an alert flow"],
		handler: Effect.fn("McpTool.backtestAlertFlow")(function* (params) {
			const tenant = yield* CurrentMcpTenant
			const toError = toFlowMcpError("backtest_alert_flow")
			const graph =
				params.graph ?? (params.flow_id === undefined ? undefined : yield* savedGraph(params.flow_id))
			if (graph === undefined)
				return yield* new McpInvalidInputError({
					message: "Pass the graph to replay, or flow_id for a saved flow.",
					parameter: "graph",
				})
			const backtests = yield* AlertFlowBacktestService
			const result = yield* backtests
				.backtest(tenant.orgId, graph, params.days)
				.pipe(Effect.mapError(toError))
			yield* Effect.annotateCurrentSpan({ orgId: tenant.orgId, "result.rowCount": result.runs })
			return toBacktestOutput(result)
		}),
		render: (output) => ({
			title: `Alert Flow Backtest: last ${output.days} day${output.days === 1 ? "" : "s"}`,
			blocks: [
				doc.fields([
					["Runs", output.runs],
					["Incidents the flow opens", output.incidentsOpened],
					["Incidents the rules open alone", output.ruleIncidents],
				]),
				doc.heading("Nodes"),
				doc.table(
					["Node", "Runs"],
					Arr.map(output.nodes, (node) => [node.nodeId, String(node.reached)]),
				),
				doc.heading("Edges"),
				doc.table(
					["From", "To", "Runs"],
					Arr.map(output.edges, (edge) => [edge.from, edge.to, String(edge.count)]),
				),
				...(Arr.isReadonlyArrayNonEmpty(output.stopped)
					? [
							doc.heading("Stopped without acting"),
							doc.table(
								["Node", "Port", "Runs"],
								Arr.map(output.stopped, (stop) => [
									stop.nodeId,
									stop.port,
									String(stop.count),
								]),
							),
						]
					: []),
				...(Arr.isReadonlyArrayNonEmpty(output.notes)
					? [doc.heading("Not simulated"), doc.list(output.notes)]
					: []),
			],
			...(output.runs === 0
				? {
						empty: {
							message: "The signal rules did not breach in this window, so the flow never ran.",
							hints: ["Try days=14, or check the rules with list_alert_checks."],
						},
					}
				: undefined),
			notices: ["Save the graph with upsert_alert_flow once these counts look right."],
		}),
	})
}

export function registerListAlertFlowRunsTool(server: McpToolRegistrar) {
	server.define({
		name: "list_alert_flow_runs",
		title: "List Alert Flow Runs",
		description:
			"List a flow's runs, newest first: status, the group and rule that started each, the steps taken and the incident opened. Open one with get_alert_flow_run.",
		parameters: Schema.Struct({
			flow_id: P.resourceId("alertFlow", "The flow, from list_alert_flows"),
			limit: P.limit({ default: 20, max: MAX_RUNS_PER_PAGE, noun: "runs" }),
			offset: P.offset({ max: 10_000 }),
		}),
		hints: { readOnly: true },
		permission: "telemetry:read",
		phrases: ["Listing alert flow runs"],
		handler: Effect.fn("McpTool.listAlertFlowRuns")(function* (params) {
			const tenant = yield* CurrentMcpTenant
			const flows = yield* AlertFlowsService
			const flowId = yield* P.decodeResourceId("alertFlow", "flow_id")(params.flow_id)
			// One run past the page says whether an older page exists.
			const read = yield* flows
				.listRuns(tenant.orgId, flowId, { limit: Num.increment(params.limit), offset: params.offset })
				.pipe(Effect.mapError(toFlowMcpError("list_alert_flow_runs")))
			const runs = Arr.take(read, params.limit)
			yield* Effect.annotateCurrentSpan({ orgId: tenant.orgId, "result.rowCount": runs.length })
			return {
				flowId,
				runs: Arr.map(runs, toAlertFlowRunRow),
				total: runs.length,
				offset: params.offset,
				nextOffset: read.length > params.limit ? Num.sum(params.offset, params.limit) : null,
			}
		}),
		render: (output) => ({
			title: "Alert Flow Runs",
			...(output.runs.length === 0
				? {
						empty: {
							message:
								output.offset > 0
									? `No runs at offset ${output.offset}. An empty page past the start does not say whether the flow has run: read offset 0.`
									: "No runs yet: the flow starts one when a signal rule breaches. backtest_alert_flow shows what past breaches would have done.",
						},
					}
				: undefined),
			blocks:
				output.runs.length === 0
					? []
					: [
							doc.table(
								[
									"Run",
									"Status",
									"Mode",
									"Group",
									"Rule",
									"Trigger",
									"Steps",
									"Incident",
									"Started",
								],
								Arr.map(output.runs, (run) => [
									run.publicId,
									run.status,
									run.mode,
									run.groupKey,
									encodePublicId(PublicIdPrefixes.alertRule, run.triggerRuleId),
									run.triggerNodeId,
									Arr.join(
										Arr.map(
											run.steps,
											(step) =>
												`${step.nodeId}${step.port === null ? "" : `.${step.port}`}`,
										),
										" > ",
									),
									run.incidentId ?? "-",
									run.startedAt,
								]),
							),
						],
			next: [
				...Arr.map(Arr.take(output.runs, 2), (run) =>
					doc.next(
						"get_alert_flow_run",
						{ run_id: run.publicId },
						`every step of run ${run.publicId}`,
					),
				),
				...(output.nextOffset === null
					? []
					: [
							doc.next(
								"list_alert_flow_runs",
								{
									flow_id: encodePublicId(PublicIdPrefixes.alertFlow, output.flowId),
									offset: output.nextOffset,
								},
								"older runs",
							),
						]),
			],
		}),
	})
}

export function registerGetAlertFlowRunTool(server: McpToolRegistrar) {
	server.define({
		name: "get_alert_flow_run",
		title: "Get Alert Flow Run",
		description:
			"Read one alert flow run: every step with its outcome and the output it took, what it is waiting on, the context branches read, and its incident.",
		parameters: Schema.Struct({
			run_id: P.resourceId("alertFlowRun", "The run, from list_alert_flow_runs"),
		}),
		hints: { readOnly: true },
		permission: "telemetry:read",
		phrases: ["Reading an alert flow run"],
		handler: Effect.fn("McpTool.getAlertFlowRun")(function* (params) {
			const tenant = yield* CurrentMcpTenant
			const flows = yield* AlertFlowsService
			const runId = yield* P.decodeResourceId("alertFlowRun", "run_id")(params.run_id)
			const run = yield* flows
				.getRun(tenant.orgId, runId)
				.pipe(Effect.mapError(toFlowMcpError("get_alert_flow_run")))
			return { run: toAlertFlowRunRow(run) }
		}),
		render: (output) => ({
			title: `Alert Flow Run ${output.run.publicId}`,
			blocks: [
				doc.fields([
					["Status", output.run.status],
					["Mode", output.run.mode],
					["Group", output.run.groupKey],
					["Trigger", output.run.triggerNodeId],
					["Incident", output.run.incidentId ?? undefined],
					["Investigation", output.run.investigationId ?? undefined],
					["Started", output.run.startedAt],
					["Ended", output.run.endedAt ?? undefined],
				]),
				doc.table(
					["Node", "Port", "Outcome", "Detail", "Started", "Ended"],
					Arr.map(output.run.steps, (step) => [
						step.nodeId,
						step.port ?? (step.endedAt === null ? "(waiting)" : "(none)"),
						step.outcome,
						step.detail ?? "",
						step.startedAt,
						step.endedAt ?? "",
					]),
				),
				...(Arr.isReadonlyArrayNonEmpty(output.run.waiting)
					? [
							doc.heading("Waiting"),
							doc.list(Arr.map(output.run.waiting, (w) => `${w.nodeId} until ${w.wakeAt}`)),
						]
					: []),
				// What the branches compared: trigger and signal values, gathered counts, the diagnosis.
				doc.heading("Context"),
				doc.code("json", stringifyJsonPretty(output.run.context) ?? "{}"),
			],
			next: [doc.next("get_alert_flow", { flow_id: output.run.flowId }, "the flow this run walked")],
		}),
	})
}
