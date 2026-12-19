import { assert, describe, it } from "@effect/vitest"
import {
	AlertFlowGraph,
	AlertFlowId,
	AlertFlowRunId,
	AlertRuleId,
	InvestigationId,
	OrgId,
} from "@maple/domain/http"
import { Effect, Layer, Schema } from "effect"

import { WorkflowEngine } from "effect/workflow"
import {
	AlertFlowPorts,
	AlertFlowWorkflow,
	executeAlertFlowWorkflow,
	type AlertFlowPortsApi,
	type AlertFlowWorkflowPayload,
	type DiagnosisReadResult,
	type IncidentFact,
} from "./alert-flow-workflow"

const orgId = Schema.decodeSync(OrgId)("org_wf_unit")
const flowId = Schema.decodeSync(AlertFlowId)("0199e000-0000-7000-8000-000000000001")
const runId = Schema.decodeSync(AlertFlowRunId)("0199e000-0000-7000-8000-000000000002")
const ruleA = Schema.decodeSync(AlertRuleId)("0199e000-0000-7000-8000-000000000010")
const ruleB = Schema.decodeSync(AlertRuleId)("0199e000-0000-7000-8000-000000000011")
const dest1 = "0199e000-0000-7000-8000-000000000020"
const decodeGraph = Schema.decodeUnknownSync(AlertFlowGraph)

const makePayload = (overrides: Partial<AlertFlowWorkflowPayload> = {}): AlertFlowWorkflowPayload => ({
	orgId,
	runId,
	flowId,
	version: 1,
	mode: "live",
	groupKey: "__total__",
	triggerRuleId: ruleA,
	triggerNodeId: "sig_a",
	startedAt: 0,
	initialContext: {
		trigger: {
			signalNodeId: "sig_a",
			value: 10,
			severity: "critical",
			groupKey: "__total__",
			labels: {},
		},
		signals: { sig_a: { value: 10 } },
		gather: {},
		diagnosis: null,
	},
	...overrides,
})

const makeStubPorts = (
	graph: AlertFlowGraph,
	overrides: Partial<AlertFlowPortsApi> = {},
): AlertFlowPortsApi => ({
	loadFlowFacts: () =>
		Effect.succeed({
			graph,
			flowName: "Test Flow",
			ruleNames: new Map([
				[ruleA, "Errors"],
				[ruleB, "Latency"],
			]),
			stopReason: null,
		}),
	readSignals: () =>
		Effect.succeed({
			signals: new Map([[`${ruleA}\u0000__total__`, 0]]),
			values: new Map([[`${ruleA}\u0000__total__`, { value: 10, severity: "critical" }]]),
		}),
	isTriggerBreaching: () => Effect.succeed(true),
	checkDeployInWindow: () => Effect.succeed(false),
	checkSilenced: () => Effect.succeed({ silenced: false, maintenance: false }),
	gatherItem: (_org, item) => Effect.succeed({ type: item.type, lines: ["line-1", "line-2"] }),
	admitInvestigation: (_payload, _flow, _rule, node, _ctx, nowMs) =>
		Effect.succeed({
			investigationId: Schema.decodeSync(InvestigationId)(
				node.id === "inv_1"
					? "0199e000-0000-7000-8000-000000000101"
					: "0199e000-0000-7000-8000-000000000102",
			),
			startedAtMs: nowMs,
		}),
	kickoffInvestigation: () => Effect.succeed("started"),
	readDiagnosis: () => Effect.succeed({ status: "pending" } satisfies DiagnosisReadResult),
	act: () =>
		Effect.succeed({
			outcome: "sent",
			detail: "notify: 1 queued",
			incidentId: "0199e000-0000-7000-8000-000000000999",
			output: { queued: 1 },
		}),
	readIncident: () => Effect.succeed(null),
	countRepeatedIncidents: () => Effect.succeed(1),
	resolveRunIncident: () => Effect.void,
	noteWaitingStep: () => Effect.void,
	...overrides,
})

const runOnMemory = (ports: AlertFlowPortsApi) =>
	AlertFlowWorkflow.toLayer(executeAlertFlowWorkflow).pipe(
		Layer.provideMerge(WorkflowEngine.layerMemory),
		Layer.provide(Layer.succeed(AlertFlowPorts, ports)),
	)

describe("AlertFlowWorkflow (WorkflowEngine.layerMemory + TestClock)", () => {
	it.effect("handles conditional branch merges without deadlocking on the untaken branch", () => {
		const graph = decodeGraph({
			nodes: [
				{ id: "sig_a", kind: "signal", rule_id: ruleA },
				{
					id: "decide",
					kind: "branch",
					paths: [{ id: "high", when: [{ field: "trigger.value", op: "gt", value: 50 }] }],
				},
				{ id: "gather_high", kind: "gather", items: [{ type: "top_failing_routes", limit: 5 }] },
				{ id: "notify_all", kind: "notify", destination_ids: [dest1], severity: "warning" },
			],
			edges: [
				{ from: "sig_a", to: "decide" },
				{ from: "decide.high", to: "gather_high" },
				{ from: "gather_high", to: "notify_all" },
				{ from: "decide.otherwise", to: "notify_all" },
			],
		})

		let gatherCalls = 0
		const actedNodes: Array<string> = []
		const ports = makeStubPorts(graph, {
			gatherItem: (_org, item) => {
				gatherCalls += 1
				return Effect.succeed({ type: item.type, lines: ["x"] })
			},
			act: (_p, _f, node) => {
				actedNodes.push(node.id)
				return Effect.succeed({
					outcome: "would_send",
					detail: "shadow",
					incidentId: null,
					output: null,
				})
			},
		})

		return Effect.gen(function* () {
			const result = yield* AlertFlowWorkflow.execute(makePayload({ mode: "shadow" }))
			assert.isTrue(result.acted)
			assert.strictEqual(gatherCalls, 0)
			assert.deepStrictEqual(actedNodes, ["notify_all"])
		}).pipe(Effect.provide(runOnMemory(ports)))
	})

	it.effect(
		"passes distinct phase-scoped idempotency keys when a notify node is shared between signal and resolved phases",
		() => {
			const graph = decodeGraph({
				nodes: [
					{ id: "sig_a", kind: "signal", rule_id: ruleA },
					{ id: "resolved", kind: "incident_event", event: { type: "resolved" } },
					{ id: "shared_notify", kind: "notify", destination_ids: [dest1], severity: "critical" },
				],
				edges: [
					{ from: "sig_a", to: "shared_notify" },
					{ from: "resolved", to: "shared_notify" },
				],
			})

			let incident: IncidentFact | null = null
			const actCalls: Array<{ readonly nodeId: string; readonly key: string | undefined }> = []
			const ports = makeStubPorts(graph, {
				isTriggerBreaching: () => Effect.succeed(false),
				act: (_p, _f, node, _a, _s, _c, _now, idempotencyKey) => {
					actCalls.push({ nodeId: node.id, key: idempotencyKey })
					if (incident === null) {
						incident = {
							id: "0199e000-0000-7000-8000-000000000997" as IncidentFact["id"],
							status: "open",
							acknowledgedAt: null,
							firstTriggeredAt: 0,
						}
					}
					return Effect.succeed({
						outcome: "sent",
						detail: "notify: 1 queued",
						incidentId: incident.id,
						output: { queued: 1 },
					})
				},
				readIncident: () => Effect.succeed(incident),
				resolveRunIncident: () =>
					Effect.sync(() => {
						if (incident !== null) incident = { ...incident, status: "resolved" }
					}),
			})

			return Effect.gen(function* () {
				const result = yield* AlertFlowWorkflow.execute(makePayload())
				assert.isTrue(result.acted)
				assert.deepStrictEqual(actCalls, [
					{ nodeId: "shared_notify", key: undefined },
					{ nodeId: "shared_notify", key: "lifecycle:resolved:shared_notify" },
				])
			}).pipe(Effect.provide(runOnMemory(ports)))
		},
	)

	it.effect(
		"scopes shared nodes across distinct lifecycle events (repeated + resolved) independently",
		() => {
			const graph = decodeGraph({
				nodes: [
					{ id: "sig_a", kind: "signal", rule_id: ruleA },
					{ id: "notify_open", kind: "notify", destination_ids: [dest1], severity: "critical" },
					{
						id: "rep",
						kind: "incident_event",
						event: { type: "repeated", count: 2, within_minutes: 60 },
					},
					{ id: "res", kind: "incident_event", event: { type: "resolved" } },
					{ id: "res_gather", kind: "gather", items: [{ type: "recent_deploys", limit: 3 }] },
					{
						id: "shared_branch",
						kind: "branch",
						paths: [
							{
								id: "has_deploys",
								when: [{ field: "gather.res_gather.count", op: "gte", value: 1 }],
							},
						],
					},
					{ id: "notify_deploys", kind: "notify", destination_ids: [dest1], severity: "warning" },
					{ id: "notify_other", kind: "notify", destination_ids: [dest1], severity: "warning" },
				],
				edges: [
					{ from: "sig_a", to: "notify_open" },
					{ from: "rep", to: "shared_branch" },
					{ from: "res", to: "res_gather" },
					{ from: "res_gather", to: "shared_branch" },
					{ from: "shared_branch.has_deploys", to: "notify_deploys" },
					{ from: "shared_branch.otherwise", to: "notify_other" },
				],
			})

			let incident: IncidentFact | null = null
			const actedNodes: Array<string> = []
			const ports = makeStubPorts(graph, {
				isTriggerBreaching: () => Effect.succeed(false),
				countRepeatedIncidents: () => Effect.succeed(2),
				act: (_p, _f, node) => {
					actedNodes.push(node.id)
					if (incident === null) {
						incident = {
							id: "0199e000-0000-7000-8000-000000000996" as IncidentFact["id"],
							status: "open",
							acknowledgedAt: null,
							firstTriggeredAt: 0,
						}
					}
					return Effect.succeed({
						outcome: "sent",
						detail: "notify: 1 queued",
						incidentId: incident.id,
						output: { queued: 1 },
					})
				},
				readIncident: () => Effect.succeed(incident),
				resolveRunIncident: () =>
					Effect.sync(() => {
						if (incident !== null) incident = { ...incident, status: "resolved" }
					}),
			})

			return Effect.gen(function* () {
				const result = yield* AlertFlowWorkflow.execute(makePayload())
				assert.isTrue(result.acted)
				// `rep` takes `otherwise` (`notify_other`) while `res` gathers deploys and takes `has_deploys` (`notify_deploys`).
				assert.include(actedNodes, "notify_open")
				assert.include(actedNodes, "notify_other")
				assert.include(actedNodes, "notify_deploys")
			}).pipe(Effect.provide(runOnMemory(ports)))
		},
	)
})
