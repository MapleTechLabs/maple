import { assert, describe, it } from "@effect/vitest"
import {
	AlertFlowGraph,
	AlertFlowId,
	AlertFlowRunId,
	AlertRuleId,
	InvestigationId,
	OrgId,
} from "@maple/domain/http"
import { Duration, Effect, Layer, Schema } from "effect"
import { TestClock } from "effect/testing"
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
	it.effect(
		"performs true AND-join across parallel gather branches before evaluating downstream branch",
		() => {
			const graph = decodeGraph({
				nodes: [
					{ id: "sig_a", kind: "signal", rule_id: ruleA },
					{ id: "gather_a", kind: "gather", items: [{ type: "top_failing_routes", limit: 5 }] },
					{ id: "gather_b", kind: "gather", items: [{ type: "recent_deploys", limit: 3 }] },
					{
						id: "decide",
						kind: "branch",
						paths: [
							{
								id: "both_found",
								when: [
									{ field: "gather.gather_a.count", op: "gte", value: 2 },
									{ field: "gather.gather_b.count", op: "gte", value: 1 },
								],
							},
						],
					},
					{ id: "page_both", kind: "notify", destination_ids: [dest1], severity: "critical" },
					{ id: "page_other", kind: "notify", destination_ids: [dest1], severity: "warning" },
				],
				edges: [
					{ from: "sig_a", to: "gather_a" },
					{ from: "sig_a", to: "gather_b" },
					{ from: "gather_a", to: "decide" },
					{ from: "gather_b", to: "decide" },
					{ from: "decide.both_found", to: "page_both" },
					{ from: "decide.otherwise", to: "page_other" },
				],
			})

			const actedNodes: Array<string> = []
			const ports = makeStubPorts(graph, {
				gatherItem: (_org, item) =>
					item.type === "top_failing_routes"
						? Effect.succeed({ type: item.type, lines: ["POST /pay", "GET /cart"] })
						: Effect.succeed({ type: item.type, lines: ["api deadbeef"] }),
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
				assert.deepStrictEqual(actedNodes, ["page_both"])
			}).pipe(Effect.provide(runOnMemory(ports)))
		},
	)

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
		"supports multiple investigate nodes independently and exits immediately when kickoff is unavailable",
		() => {
			const graph = decodeGraph({
				nodes: [
					{ id: "sig_a", kind: "signal", rule_id: ruleA },
					{ id: "inv_1", kind: "investigate", timeout_minutes: 10 },
					{ id: "inv_2", kind: "investigate", timeout_minutes: 10 },
					{ id: "notify_ok", kind: "notify", destination_ids: [dest1], severity: "critical" },
					{ id: "notify_timeout", kind: "notify", destination_ids: [dest1], severity: "warning" },
				],
				edges: [
					{ from: "sig_a", to: "inv_1" },
					{ from: "inv_1.diagnosis", to: "inv_2" },
					{ from: "inv_2.diagnosis", to: "notify_ok" },
					{ from: "inv_2.timeout", to: "notify_timeout" },
				],
			})

			const inv1Id = Schema.decodeSync(InvestigationId)("0199e000-0000-7000-8000-000000000101")
			const inv2Id = Schema.decodeSync(InvestigationId)("0199e000-0000-7000-8000-000000000102")
			const admittedPairs: Array<readonly [string, string]> = []
			const kickoffPairs: Array<readonly [string, string]> = []
			const diagnosisPairs: Array<readonly [string, string]> = []
			const actedNodes: Array<string> = []
			const ports = makeStubPorts(graph, {
				admitInvestigation: (_p, _f, _r, node, _ctx, nowMs) => {
					const id = node.id === "inv_1" ? inv1Id : inv2Id
					admittedPairs.push([node.id, id])
					return Effect.succeed({ investigationId: id, startedAtMs: nowMs })
				},
				kickoffInvestigation: (_p, _f, _r, node, _ctx, investigationId) => {
					kickoffPairs.push([node.id, investigationId])
					return Effect.succeed(node.id === "inv_1" ? "started" : "unavailable")
				},
				readDiagnosis: (_org, investigationId, node) => {
					diagnosisPairs.push([node.id, investigationId])
					return investigationId === inv1Id
						? Effect.succeed({
								status: "done",
								landedAtMs: 0,
								diagnosis: {
									status: "diagnosed",
									confidence: "high",
									severity: "high",
									classification: null,
									headline: "DB pool saturated",
									suspectedCause: "leaked tx",
								},
							})
						: Effect.succeed({ status: "pending" })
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
				assert.deepStrictEqual(admittedPairs, [
					["inv_1", inv1Id],
					["inv_2", inv2Id],
				])
				assert.deepStrictEqual(kickoffPairs, [
					["inv_1", inv1Id],
					["inv_2", inv2Id],
				])
				assert.deepStrictEqual(diagnosisPairs, [["inv_1", inv1Id]])
				// inv_2 returned "unavailable" so it took timeout immediately with zero clock advance!
				assert.deepStrictEqual(actedNodes, ["notify_timeout"])
			}).pipe(Effect.provide(runOnMemory(ports)))
		},
	)

	it.effect("resolves open incident via durable finalizer when workflow is interrupted", () => {
		const graph = decodeGraph({
			nodes: [
				{ id: "sig_a", kind: "signal", rule_id: ruleA },
				{ id: "notify", kind: "notify", destination_ids: [dest1], severity: "critical" },
			],
			edges: [{ from: "sig_a", to: "notify" }],
		})

		const resolvedNotes: Array<string> = []
		let incident: IncidentFact | null = null
		const ports = makeStubPorts(graph, {
			act: () => {
				incident = {
					id: "0199e000-0000-7000-8000-000000000999" as IncidentFact["id"],
					status: "open",
					acknowledgedAt: null,
					firstTriggeredAt: 0,
				}
				return Effect.succeed({
					outcome: "sent",
					detail: "notify: 1 queued",
					incidentId: incident.id,
					output: { queued: 1 },
				})
			},
			readIncident: () => Effect.succeed(incident),
			resolveRunIncident: (_org, _run, note) =>
				Effect.sync(() => {
					resolvedNotes.push(note)
					if (incident !== null) incident = { ...incident, status: "resolved" }
				}),
		})

		return Effect.gen(function* () {
			const execId = yield* AlertFlowWorkflow.execute(makePayload(), { discard: true })
			yield* TestClock.adjust(Duration.millis(10))
			assert.isNotNull(incident)
			yield* AlertFlowWorkflow.interrupt(execId)
			yield* TestClock.adjust(Duration.millis(10))
			assert.strictEqual(resolvedNotes.length, 1)
			assert.strictEqual((incident as IncidentFact | null)?.status, "resolved")
		}).pipe(Effect.provide(runOnMemory(ports)))
	})

	it.effect(
		"does not let an inherited diagnosis from an upstream gather branch overwrite a newer sibling investigation at a join",
		() => {
			const graph = decodeGraph({
				nodes: [
					{ id: "sig_a", kind: "signal", rule_id: ruleA },
					{
						id: "inv_1",
						kind: "investigate",
						timeout_minutes: 5,
						classify: { question: "Owner?", choices: ["team_a", "team_b"] },
					},
					{
						id: "inv_2",
						kind: "investigate",
						timeout_minutes: 5,
						classify: { question: "Owner?", choices: ["team_a", "team_b"] },
					},
					{ id: "g", kind: "gather", items: [{ type: "error_traces", limit: 5 }] },
					{
						id: "route",
						kind: "branch",
						paths: [
							{
								id: "is_b",
								when: [{ field: "diagnosis.classification", op: "eq", value: "team_b" }],
							},
						],
					},
					{ id: "notify_b", kind: "notify", destination_ids: [dest1], severity: "critical" },
					{ id: "notify_other", kind: "notify", destination_ids: [dest1], severity: "warning" },
				],
				edges: [
					{ from: "sig_a", to: "inv_1" },
					{ from: "inv_1.diagnosis", to: "inv_2" },
					{ from: "inv_1.diagnosis", to: "g" },
					// Place `g` (which inherited inv_1's team_a diagnosis) AFTER inv_2 (which updated to team_b).
					{ from: "inv_2.diagnosis", to: "route" },
					{ from: "g", to: "route" },
					{ from: "route.is_b", to: "notify_b" },
					{ from: "route.otherwise", to: "notify_other" },
				],
			})

			const inv1Id = Schema.decodeSync(InvestigationId)("0199e000-0000-7000-8000-000000000201")
			const inv2Id = Schema.decodeSync(InvestigationId)("0199e000-0000-7000-8000-000000000202")
			const actedNodes: Array<string> = []
			const ports = makeStubPorts(graph, {
				admitInvestigation: (_p, _f, _r, node, _c, nowMs) =>
					Effect.succeed({
						investigationId: node.id === "inv_1" ? inv1Id : inv2Id,
						startedAtMs: nowMs,
					}),
				kickoffInvestigation: () => Effect.succeed("started"),
				readDiagnosis: (_org, _invId, node) =>
					Effect.succeed({
						status: "done",
						landedAtMs: 0,
						diagnosis: {
							status: "diagnosed",
							confidence: "high",
							severity: "high",
							classification: node.id === "inv_1" ? "team_a" : "team_b",
							headline: node.id === "inv_1" ? "team_a" : "team_b",
							suspectedCause: null,
						},
					}),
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
				assert.deepStrictEqual(actedNodes, ["notify_b"])
			}).pipe(Effect.provide(runOnMemory(ports)))
		},
	)

	it.effect(
		"seeds trigger signal for lifecycle paths so a resolved branch reads signal.<trigger>.value",
		() => {
			const graph = decodeGraph({
				nodes: [
					{ id: "sig_a", kind: "signal", rule_id: ruleA },
					{ id: "notify_open", kind: "notify", destination_ids: [dest1], severity: "critical" },
					{ id: "resolved", kind: "incident_event", event: { type: "resolved" } },
					{
						id: "check_val",
						kind: "branch",
						paths: [
							{
								id: "high",
								when: [{ field: "signal.sig_a.value", op: "gte", value: 5 }],
							},
						],
					},
					{ id: "notify_high", kind: "notify", destination_ids: [dest1], severity: "warning" },
					{ id: "notify_low", kind: "notify", destination_ids: [dest1], severity: "warning" },
				],
				edges: [
					{ from: "sig_a", to: "notify_open" },
					{ from: "resolved", to: "check_val" },
					{ from: "check_val.high", to: "notify_high" },
					{ from: "check_val.otherwise", to: "notify_low" },
				],
			})

			let incident: IncidentFact | null = null
			const actedNodes: Array<string> = []
			const ports = makeStubPorts(graph, {
				isTriggerBreaching: () => Effect.succeed(false),
				act: (_p, _f, node) => {
					actedNodes.push(node.id)
					if (incident === null) {
						incident = {
							id: "0199e000-0000-7000-8000-000000000998" as IncidentFact["id"],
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
				// Start with empty `signals` just like AlertFlowRunner's immutable replay seed.
				const base = makePayload()
				const result = yield* AlertFlowWorkflow.execute({
					...base,
					initialContext: { ...base.initialContext, signals: {} },
				})
				assert.isTrue(result.acted)
				assert.deepStrictEqual(actedNodes, ["notify_open", "notify_high"])
			}).pipe(Effect.provide(runOnMemory(ports)))
		},
	)

	it.effect(
		"preserves a correlated signal sample over a gather path's inherited trigger value at an AND-join regardless of edge order",
		() => {
			const graph = decodeGraph({
				nodes: [
					{ id: "sig_a", kind: "signal", rule_id: ruleA },
					{ id: "sig_b", kind: "signal", rule_id: ruleB },
					{ id: "corr", kind: "correlate", mode: "all", within_minutes: 5, match_groups_on: [] },
					{ id: "g", kind: "gather", items: [{ type: "error_traces", limit: 5 }] },
					{
						id: "route",
						kind: "branch",
						paths: [
							{
								id: "still_high",
								when: [{ field: "signal.sig_a.value", op: "gte", value: 5 }],
							},
						],
					},
					{ id: "notify_high", kind: "notify", destination_ids: [dest1], severity: "critical" },
					{ id: "notify_low", kind: "notify", destination_ids: [dest1], severity: "warning" },
				],
				edges: [
					{ from: "sig_a", to: "corr" },
					{ from: "sig_b", to: "corr" },
					{ from: "sig_a", to: "g" },
					// Place `g` (which inherited sig_a trigger value = 10) AFTER `corr` (which observed 2).
					{ from: "corr.met", to: "route" },
					{ from: "g", to: "route" },
					{ from: "route.still_high", to: "notify_high" },
					{ from: "route.otherwise", to: "notify_low" },
				],
			})

			const actedNodes: Array<string> = []
			const ports = makeStubPorts(graph, {
				readSignals: () =>
					Effect.succeed({
						signals: new Map([
							[`${ruleA}\u0000__total__`, 0],
							[`${ruleB}\u0000__total__`, 0],
						]),
						values: new Map([
							[`${ruleA}\u0000__total__`, { value: 2, severity: "warning" }],
							[`${ruleB}\u0000__total__`, { value: 42, severity: "critical" }],
						]),
					}),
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
				// sig_a dropped from 10 to 2 at correlate time, so branch must take `otherwise` (notify_low).
				assert.deepStrictEqual(actedNodes, ["notify_low"])
			}).pipe(Effect.provide(runOnMemory(ports)))
		},
	)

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

	it.effect(
		"handles prototype-key signal node ids like 'constructor' in causal signal provenance merges",
		() => {
			const graph = decodeGraph({
				nodes: [
					{ id: "constructor", kind: "signal", rule_id: ruleA },
					{ id: "sig_b", kind: "signal", rule_id: ruleB },
					{ id: "corr", kind: "correlate", mode: "all", within_minutes: 5, match_groups_on: [] },
					{ id: "g", kind: "gather", items: [{ type: "error_traces", limit: 5 }] },
					{
						id: "route",
						kind: "branch",
						paths: [
							{
								id: "still_high",
								when: [{ field: "signal.constructor.value", op: "gte", value: 5 }],
							},
						],
					},
					{ id: "notify_high", kind: "notify", destination_ids: [dest1], severity: "critical" },
					{ id: "notify_low", kind: "notify", destination_ids: [dest1], severity: "warning" },
				],
				edges: [
					{ from: "constructor", to: "corr" },
					{ from: "sig_b", to: "corr" },
					{ from: "constructor", to: "g" },
					{ from: "corr.met", to: "route" },
					{ from: "g", to: "route" },
					{ from: "route.still_high", to: "notify_high" },
					{ from: "route.otherwise", to: "notify_low" },
				],
			})

			const actedNodes: Array<string> = []
			const ports = makeStubPorts(graph, {
				readSignals: () =>
					Effect.succeed({
						signals: new Map([
							[`${ruleA}\u0000__total__`, 0],
							[`${ruleB}\u0000__total__`, 0],
						]),
						values: new Map([
							[`${ruleA}\u0000__total__`, { value: 2, severity: "warning" }],
							[`${ruleB}\u0000__total__`, { value: 42, severity: "critical" }],
						]),
					}),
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
				const base = makePayload({ mode: "shadow", triggerNodeId: "constructor" })
				const result = yield* AlertFlowWorkflow.execute({
					...base,
					initialContext: {
						...base.initialContext,
						trigger: { ...base.initialContext.trigger, signalNodeId: "constructor" },
						signals: {},
					},
				})
				assert.isTrue(result.acted)
				assert.deepStrictEqual(actedNodes, ["notify_low"])
			}).pipe(Effect.provide(runOnMemory(ports)))
		},
	)
})
