import { assert, describe, it } from "@effect/vitest"
import * as PG from "@maple-dev/effect-orm/postgres"
import { AlertFlowDeferreds, AlertFlowRuns } from "@maple/db/tables"
import {
	AlertFlowGraph,
	AlertFlowId,
	AlertFlowRunId,
	AlertRuleId,
	InvestigationId,
	OrgId,
} from "@maple/domain/http"
import { Database } from "@maple/backend-platform/DatabaseLive"
import { useFreshTestDb } from "@maple/backend-testing/test-pglite"
import type { AlertFlowNodeOf } from "@maple/domain/alert-flows"
import { Array as Arr, Effect, Fiber, Layer, Schema } from "effect"
import { TestClock } from "effect/testing"

import { WorkflowEngine } from "effect/workflow"
import { buildInvestigationPayload } from "./alert-flow-run-inputs"
import { runClaimedWorkflow, WorkflowActivityProjection } from "./pg-workflow-engine"
import {
	AlertFlowPorts,
	AlertFlowWorkflow,
	executeAlertFlowWorkflow,
	type AlertFlowPortsApi,
	type AlertFlowWorkflowPayload,
	type DiagnosisReadResult,
	type IncidentFact,
} from "./alert-flow-workflow"

const freshDb = useFreshTestDb()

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

describe("buildInvestigationPayload", () => {
	const node: AlertFlowNodeOf<"investigate"> = { id: "inv_1", kind: "investigate", timeout_minutes: 10 }
	const subjectOf = (groupKey: string) => {
		const { subject } = buildInvestigationPayload(
			{ groupKey, startedAt: 0 },
			"Checkout",
			"Errors",
			node,
			makePayload().initialContext,
		)
		return subject
	}

	it("names the group of a grouped rule, and none for a rule without one", () => {
		assert.strictEqual(subjectOf("/api/pay").title, "Checkout: Errors breached for /api/pay")
		assert.strictEqual(subjectOf("__total__").title, "Checkout: Errors breached")
		assert.notInclude(subjectOf("__total__").prompt, "__total__")
	})
})

describe("AlertFlowWorkflow (WorkflowEngine.layerMemory + TestClock)", () => {
	it.effect("says what a wait without a recheck and an any-of correlation did", () => {
		const graph = decodeGraph({
			nodes: [
				{ id: "sig_a", kind: "signal", rule_id: ruleA },
				{ id: "sig_b", kind: "signal", rule_id: ruleB },
				{ id: "either", kind: "correlate", mode: "any", within_minutes: 5, match_groups_on: [] },
				{ id: "pause", kind: "wait", minutes: 3, recheck: false },
				{ id: "notify_all", kind: "notify", destination_ids: [dest1], severity: "warning" },
			],
			edges: [
				{ from: "sig_a", to: "either" },
				{ from: "sig_b", to: "either" },
				{ from: "either.met", to: "pause" },
				{ from: "pause", to: "notify_all" },
			],
		})
		const details = new Map<string, string | null>()
		const projection = Layer.succeed(WorkflowActivityProjection, {
			setStep: (step) => void details.set(step.nodeId, step.detail),
			setContext: () => undefined,
		})
		return Effect.gen(function* () {
			const fiber = yield* Effect.forkChild(AlertFlowWorkflow.execute(makePayload()))
			// The engine arms its sleep at a time of its own, so the clock moves until the run is over.
			yield* Effect.raceFirst(Fiber.join(fiber), Effect.forever(TestClock.adjust("1 minute")))
			assert.strictEqual(details.get("either"), "a signal breaching")
			assert.strictEqual(details.get("pause"), "waited 3m")
		}).pipe(Effect.provide(runOnMemory(makeStubPorts(graph)).pipe(Layer.provideMerge(projection))))
	})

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

	it.effect(
		"retires the unacknowledged DurableClock when IncidentResolvedDeferred wins so tokensJson and nextWakeAt drop it",
		() => {
			const testDb = freshDb()
			const graph = decodeGraph({
				nodes: [
					{ id: "sig_a", kind: "signal", rule_id: ruleA },
					{ id: "notify_open", kind: "notify", destination_ids: [dest1], severity: "critical" },
					{
						id: "unack_30m",
						kind: "incident_event",
						event: { type: "unacknowledged", after_minutes: 30 },
					},
					{ id: "notify_escalate", kind: "notify", destination_ids: [dest1], severity: "critical" },
					{ id: "res", kind: "incident_event", event: { type: "resolved" } },
					{ id: "wait_post_res", kind: "wait", minutes: 60, recheck: false },
					{ id: "notify_followup", kind: "notify", destination_ids: [dest1], severity: "warning" },
				],
				edges: [
					{ from: "sig_a", to: "notify_open" },
					{ from: "unack_30m", to: "notify_escalate" },
					{ from: "res", to: "wait_post_res" },
					{ from: "wait_post_res", to: "notify_followup" },
				],
			})

			const t0 = 1_000
			const tResolve = t0 + 5 * 60_000
			const MINUTE = 60_000
			let breaching = true
			let incident: IncidentFact | null = null
			const ports = makeStubPorts(graph, {
				isTriggerBreaching: () => Effect.succeed(breaching),
				act: () => {
					if (incident === null) {
						incident = {
							id: "0199e000-0000-7000-8000-000000000995" as IncidentFact["id"],
							status: "open",
							acknowledgedAt: null,
							firstTriggeredAt: t0,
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
				const database = yield* Database
				const [seeded] = yield* database.execute((db) =>
					db.run(
						PG.insertInto(AlertFlowRuns)
							.values({
								id: runId,
								orgId,
								flowId,
								version: 1,
								mode: "live",
								groupKey: "__total__",
								triggerRuleId: ruleA,
								triggerNodeId: "sig_a",
								status: "running",
								tokensJson: { tokens: [], visited: [] },
								contextJson: {},
								incidentId: null,
								investigationId: null,
								nextWakeAt: t0,
								claimedAt: t0,
								attempt: 1,
								failures: 0,
								acted: false,
								engineVersion: 2,
								startedAt: t0,
								endedAt: null,
								updatedAt: t0,
							})
							.returning(),
					),
				)
				if (seeded === undefined) return yield* Effect.fail("expected seeded run")

				const payload = makePayload({ startedAt: t0 })

				// Tick 1 at t0: opens incident and suspends waiting on the 30m unacknowledged clock.
				const r1 = yield* runClaimedWorkflow({
					database,
					now: Effect.succeed(t0),
					run: seeded,
					decideAt: t0,
					workflow: AlertFlowWorkflow,
					payload,
					execute: executeAlertFlowWorkflow,
					onSuspend: (_db, _row, earliestClockMs, decideAt) =>
						Effect.succeed({
							status: "incident_open" as const,
							nextWakeAt: earliestClockMs ?? decideAt + 60_000,
						}),
					statusForSuccess: () => "completed" as const,
					leaseRenewMs: null,
				}).pipe(Effect.provideService(AlertFlowPorts, ports))

				assert.strictEqual(r1.outcome, "suspended")
				if (r1.outcome === "suspended") assert.strictEqual(r1.nextWakeAt, t0 + 30 * MINUTE)

				const [afterTick1] = yield* database.execute((db) =>
					db.run(
						PG.from(AlertFlowRuns)
							.select()
							.where(($) => [$.id.eq(runId)]),
					),
				)
				assert.isDefined(afterTick1)
				assert.isTrue(
					Arr.some(afterTick1?.tokensJson.tokens ?? [], (token) => token.nodeId === "unack_30m"),
				)

				// Tick 2 at t0 + 5m: incident resolves before the 30m unacked clock fires.
				// `resolved` starts a 60m wait (wakeAt = tResolve + 60m). The retired 30m unacked clock
				// must be completed and absent from `tokensJson` and `nextWakeAt`.
				breaching = false
				const [claimed2] = yield* database.execute((db) =>
					db.run(
						PG.update(AlertFlowRuns)
							.set({ claimedAt: tResolve, attempt: 2 })
							.where(($) => [$.id.eq(runId), $.attempt.eq(1)])
							.returning(),
					),
				)
				if (claimed2 === undefined) return yield* Effect.fail("expected claimed run")

				const r2 = yield* runClaimedWorkflow({
					database,
					now: Effect.succeed(tResolve),
					run: claimed2,
					decideAt: tResolve,
					workflow: AlertFlowWorkflow,
					payload,
					execute: executeAlertFlowWorkflow,
					onSuspend: (_db, _row, earliestClockMs, decideAt) =>
						Effect.succeed({
							status: "running" as const,
							nextWakeAt: earliestClockMs ?? decideAt + 60_000,
						}),
					statusForSuccess: () => "completed" as const,
					leaseRenewMs: null,
				}).pipe(Effect.provideService(AlertFlowPorts, ports))

				assert.strictEqual(r2.outcome, "suspended")
				if (r2.outcome === "suspended") assert.strictEqual(r2.nextWakeAt, tResolve + 60 * MINUTE)

				const [afterTick2] = yield* database.execute((db) =>
					db.run(
						PG.from(AlertFlowRuns)
							.select()
							.where(($) => [$.id.eq(runId)]),
					),
				)
				assert.isDefined(afterTick2)
				assert.strictEqual(afterTick2?.nextWakeAt, tResolve + 60 * MINUTE)
				assert.isFalse(
					Arr.some(afterTick2?.tokensJson.tokens ?? [], (token) => token.nodeId === "unack_30m"),
				)
				const [unackClockRow] = yield* database.execute((db) =>
					db.run(
						PG.from(AlertFlowDeferreds)
							.select("completedAt")
							.where(($) => [$.runId.eq(runId), $.name.eq("DurableClock/unacked:unack_30m")]),
					),
				)
				assert.isNotNull(unackClockRow?.completedAt ?? null)
			}).pipe(Effect.provide(testDb.layer))
		},
	)
})
