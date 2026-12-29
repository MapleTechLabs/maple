/**
 * `effect/workflow` interpreter for alert flows (`AlertFlowGraph`).
 *
 * Engine-agnostic: runs on `WorkflowEngine.layerMemory` + `TestClock` in unit tests and on
 * `PgWorkflowEngine` in production (`AlertFlowRunner`).
 *
 * Workflow consistency guarantees:
 * - Every node commits its encoded decision in a durable `Activity`, so retries replay memoized
 *   results instead of re-querying ClickHouse or re-evaluating gates at a newer timestamp.
 * - Multi-input non-correlate nodes use AND-join over all reachable upstream branches (branches
 *   whose incoming edges did not match resolve immediately as inactive, so conditional merges
 *   never deadlock).
 * - Multiple `investigate` nodes are supported independently (per-node `investigationId`), and
 *   unavailable/failed investigations exit via `timeout` immediately rather than polling until
 *   `timeout_minutes`.
 * - Action nodes (`notify`, `page`, `status_page`) and incident cleanup run as transactional
 *   activities (`PgWorkflowTransactional = true`) so domain writes, step logs, run projections,
 *   and the workflow journal commit in one fenced Postgres transaction.
 */
import { nodeById, type FlowRunContext } from "@maple/alerting-core/flows"
import type { AlertFlowNode, AlertFlowNodeOf } from "@maple/domain/alert-flows"
import type { AlertRuleId } from "@maple/domain/http"
import { Array as Arr, Cause, Deferred, Effect, Exit, Option } from "effect"
import { Activity, DurableDeferred, Workflow, WorkflowEngine } from "effect/workflow"
import {
	currentDecisionNow,
	emptySignalMeta,
	inactiveNodeEval,
	mergeUpstreamEvals,
	partitionFlowGraph,
	type ActiveNodeInput,
	type EvalPhase,
	type NodeEval,
	type WorkflowNodeEnv,
	type WorkflowRuntimeContext,
} from "./alert-flow-context"
import {
	AlertFlowWorkflow,
	IncidentResolvedDeferred,
	TriggerEndedDeferred,
	type AlertFlowWorkflowPayload,
} from "./alert-flow-deferreds"
import {
	runActionNode,
	runBranchNode,
	runEndNode,
	runGateNode,
	runGatherNode,
	runIncidentEventNode,
	runSignalEntryNode,
	runWaitNode,
} from "./alert-flow-node-actions"
import { runCorrelateNode } from "./alert-flow-node-correlate"
import { runInvestigateNode } from "./alert-flow-node-investigate"
import { AlertFlowPorts, type IncidentFact } from "./alert-flow-ports"
import { readDurableInterruptSignal } from "./pg-workflow-engine"

// Re-export all durable deferreds, schemas, and ports so external callers keep one entry point.
export {
	AlertFlowWorkflow,
	AlertFlowWorkflowPayload,
	AlertFlowWorkflowSuccess,
	CorrelateOutcomePayload,
	correlateOutcomeDeferred,
	DiagnosisOutcomeSchema,
	diagnosisReadyDeferred,
	FlowRunContextCodec,
	IncidentAcknowledgedDeferred,
	IncidentResolvedDeferred,
	IncidentResolvedPayload,
	InvestigationDonePayload,
	investigationDoneDeferred,
	repeatedFiredDeferred,
	TriggerEndedDeferred,
} from "./alert-flow-deferreds"
export {
	AlertFlowPorts,
	type AlertFlowPortsApi,
	type DiagnosisReadResult,
	type FlowActStepAction,
	type FlowActStepOutcome,
	type IncidentFact,
	type LoadedFlowFacts,
	type SignalFacts,
} from "./alert-flow-ports"

const runActiveNode = (
	runtime: WorkflowRuntimeContext,
	node: AlertFlowNode,
	input: ActiveNodeInput,
): Effect.Effect<NodeEval, never, WorkflowNodeEnv> => {
	switch (node.kind) {
		case "end":
			return runEndNode(node, input)
		case "correlate":
			return runCorrelateNode(runtime, node, input)
		case "gate":
			return runGateNode(runtime, node, input)
		case "wait":
			return runWaitNode(runtime, node, input)
		case "gather":
			return runGatherNode(runtime, node, input)
		case "investigate":
			return runInvestigateNode(runtime, node, input)
		case "branch":
			return runBranchNode(node, input)
		case "notify":
		case "page":
		case "status_page":
			return runActionNode(runtime, node, input)
		case "signal":
		case "incident_event":
			return Effect.succeed({
				activated: false,
				takenPort: null,
				acted: input.upstreamActed,
				incidentId: input.upstreamIncidentId,
				context: input.context,
				signalMeta: input.upstreamSignalMeta,
				diagnosisMeta: input.upstreamDiagnosisMeta,
			})
	}
}

const checkIncidentResolution = (runtime: WorkflowRuntimeContext) =>
	Effect.gen(function* () {
		const { payload, executionId, facts, ports } = runtime
		const engine = yield* WorkflowEngine.WorkflowEngine
		const alreadyResolved = yield* engine.deferredResult(IncidentResolvedDeferred)
		const triggerEnded = yield* engine.deferredResult(TriggerEndedDeferred)
		const endedNote = Option.flatMap(triggerEnded, (exit) =>
			Exit.isSuccess(exit) ? Option.fromNullishOr(exit.value.note) : Option.none(),
		)
		// An episode dropped by a flow edit ends without the deferred: nothing was seen to recover.
		const recovered = Option.isSome(triggerEnded) && Option.isNone(endedNote)
		const resolveNote = Option.getOrElse(
			endedNote,
			() =>
				`Resolved: ${facts.ruleNames.get(payload.triggerRuleId) ?? "the signal"} is back within its threshold`,
		)
		let autoResolvedInTick = false
		if (Option.isNone(alreadyResolved)) {
			const currentIncident = yield* ports.readIncident(payload.orgId, payload.runId)
			const nowMs = yield* currentDecisionNow
			if (currentIncident === null || currentIncident.status !== "open") {
				yield* engine.deferredDone(IncidentResolvedDeferred, {
					workflowName: AlertFlowWorkflow._tag,
					executionId,
					deferredName: IncidentResolvedDeferred.name,
					exit: Exit.succeed({ resolvedAtMs: nowMs }),
				})
			} else {
				const breaching = yield* ports.isTriggerBreaching(payload)
				if (!breaching) {
					yield* Activity.make({
						name: "incident:auto_resolve",
						execute: ports.resolveRunIncident(
							payload.orgId,
							payload.runId,
							resolveNote,
							recovered,
						),
					})
					autoResolvedInTick = true
					yield* engine.deferredDone(IncidentResolvedDeferred, {
						workflowName: AlertFlowWorkflow._tag,
						executionId,
						deferredName: IncidentResolvedDeferred.name,
						exit: Exit.succeed({ resolvedAtMs: nowMs }),
					})
				}
			}
		}
		return { resolveNote, autoResolvedInTick }
	})

const awaitIncidentResolution = (
	runtime: WorkflowRuntimeContext,
	resolveNote: string,
	autoResolvedInTick: boolean,
) =>
	Effect.gen(function* () {
		yield* DurableDeferred.await(IncidentResolvedDeferred)
		// If `IncidentResolvedDeferred` was already committed before status-page cleanup completed
		// (e.g. crash between `closeIncident` and `resolveForAlertIncident`, or a manual resolve
		// whose best-effort status-page announcement failed), durably run idempotent cleanup here
		// so linked status-page incidents are never left open.
		if (!autoResolvedInTick) {
			yield* Activity.make({
				name: "incident:ensure_cleanup",
				execute: runtime.ports.resolveRunIncident(
					runtime.payload.orgId,
					runtime.payload.runId,
					resolveNote,
					false,
				),
			})
		}
	})

/**
 * Main `effect/workflow` handler for `AlertFlowWorkflow`.
 */
export const executeAlertFlowWorkflow = (payload: AlertFlowWorkflowPayload, executionId: string) =>
	Effect.gen(function* () {
		const ports = yield* AlertFlowPorts

		// Register durable cleanup finalizer FIRST so an explicit durable interrupt (cancel /
		// disable / delete / MAX_FAILURES) resolves any incident this run opened. Infrastructure
		// interrupts (e.g. lane-deadline timeouts) have no durable InterruptSignal and must leave
		// the open incident untouched for the retried tick to reconcile.
		yield* Workflow.addFinalizer((exit) =>
			Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)
				? Effect.gen(function* () {
						const signal = yield* readDurableInterruptSignal("the alert flow run was cancelled")
						if (Option.isNone(signal) || !signal.value.resolveIncident) return
						yield* Activity.make({
							name: "cleanup:resolve_incident",
							execute: ports.resolveRunIncident(
								payload.orgId,
								payload.runId,
								`Resolved: ${signal.value.reason}`,
								false,
							),
						})
					})
				: Effect.void,
		)

		const facts = yield* ports.loadFlowFacts(payload)
		if (facts === null || facts.stopReason !== null) {
			const reason = facts?.stopReason ?? "the flow was deleted"
			yield* Activity.make({
				name: "stop:resolve_incident",
				execute: ports.resolveRunIncident(payload.orgId, payload.runId, `Resolved: ${reason}`, false),
			})
			// Interrupt self so the engine marks the run `cancelled` consistently.
			const engine = yield* WorkflowEngine.WorkflowEngine
			yield* engine.interrupt(AlertFlowWorkflow, executionId)
			return yield* Effect.interrupt
		}

		const graph = facts.graph
		const signalRuleIds = Arr.dedupe(
			Arr.flatMap(graph.nodes, (n): ReadonlyArray<AlertRuleId> =>
				n.kind === "signal" ? [n.rule_id] : [],
			),
		)

		// Immutable base context shared by both signal and lifecycle phases: carries the trigger
		// signal seed so lifecycle branches (e.g. `resolved -> branch` checking `signal.<trigger>.value`)
		// observe it, while gather/diagnosis outputs stay scoped to the paths that produced them.
		const baseContext: FlowRunContext = {
			...payload.initialContext,
			signals: {
				[payload.triggerNodeId]: { value: payload.initialContext.trigger.value },
				...payload.initialContext.signals,
			},
		}

		// Signaled the moment any live action opens (or replays) an incident, or with `null` once
		// the signal phase finishes without opening one.
		const incidentOpenedGate = Deferred.makeUnsafe<string | null>()
		const runtime: WorkflowRuntimeContext = {
			payload,
			executionId,
			facts,
			graph,
			signalRuleIds,
			ports,
			incidentOpenedGate,
		}

		const partitioned = partitionFlowGraph(graph, payload.triggerNodeId)

		// Per-replay memoization of node evaluations, scoped by phase (`signal` vs `lifecycle:<id>`)
		// so signal-phase evaluation never caches an `incident_event` node or shared node as inactive.
		const evalCache = new Map<string, Deferred.Deferred<NodeEval>>()

		const evalNode = (
			nodeId: string,
			phase: EvalPhase,
		): Effect.Effect<NodeEval, never, WorkflowNodeEnv> =>
			Effect.suspend(() => {
				const cacheKey = `${phase.key}\u0000${nodeId}`
				const existing = evalCache.get(cacheKey)
				if (existing !== undefined) return Deferred.await(existing)
				const gate = Deferred.makeUnsafe<NodeEval>()
				evalCache.set(cacheKey, gate)
				return computeNode(nodeId, phase).pipe(
					Effect.tap((result) => Deferred.succeed(gate, result)),
					Effect.onInterrupt(() =>
						Effect.sync(() => {
							evalCache.delete(cacheKey)
						}),
					),
				)
			})

		const computeNode = (
			nodeId: string,
			phase: EvalPhase,
		): Effect.Effect<NodeEval, never, WorkflowNodeEnv> =>
			Effect.gen(function* () {
				const node = nodeById(graph, nodeId)
				if (node === undefined) return inactiveNodeEval(baseContext)

				if (node.kind === "signal") {
					if (node.id !== payload.triggerNodeId || phase.activeIncident !== null) {
						return inactiveNodeEval(baseContext)
					}
					return yield* runSignalEntryNode(runtime, node, baseContext)
				}

				if (node.kind === "incident_event") {
					if (phase.activeIncident === null) return inactiveNodeEval(baseContext)
					const fired = yield* runIncidentEventNode(runtime, node, phase.activeIncident)
					return {
						activated: fired,
						takenPort: fired ? "out" : null,
						acted: false,
						incidentId: phase.activeIncident.id,
						context: baseContext,
						signalMeta: emptySignalMeta,
						diagnosisMeta: null,
					}
				}

				// Non-entry node: wait for ALL incoming predecessors within this phase (true AND-join),
				// then activate if at least one incoming edge matched its required port.
				const incoming = Arr.filter(partitioned.incomingOf(node.id), (edge) =>
					phase.allowedNodes.has(edge.from),
				)
				if (Arr.isReadonlyArrayEmpty(incoming)) return inactiveNodeEval(baseContext)

				const upstream = yield* Effect.all(
					Arr.map(incoming, (edge) =>
						evalNode(edge.from, phase).pipe(Effect.map((res) => ({ edge, res }))),
					),
					{ concurrency: "unbounded" },
				)

				const matched = Arr.filter(
					upstream,
					({ edge, res }) => res.activated && res.takenPort === edge.port,
				)
				const anyUpstreamActed = Arr.some(upstream, ({ res }) => res.acted)
				const upstreamIncidentId =
					Option.getOrNull(
						Arr.findFirst(
							Arr.flatMap(upstream, ({ res }) =>
								res.incidentId === null ? [] : [res.incidentId],
							),
							() => true,
						),
					) ??
					phase.activeIncident?.id ??
					null

				const merged = mergeUpstreamEvals(
					baseContext,
					Arr.map(matched, ({ res }) => res),
				)

				if (Arr.isReadonlyArrayEmpty(matched)) {
					return {
						activated: false,
						takenPort: null,
						acted: anyUpstreamActed,
						incidentId: upstreamIncidentId,
						context: merged.context,
						signalMeta: merged.signalMeta,
						diagnosisMeta: merged.diagnosisMeta,
					}
				}

				return yield* runActiveNode(runtime, node, {
					phase,
					context: merged.context,
					upstreamSignalMeta: merged.signalMeta,
					upstreamDiagnosisMeta: merged.diagnosisMeta,
					upstreamActed: anyUpstreamActed,
					upstreamIncidentId,
				})
			})

		const signalPhase: EvalPhase = {
			key: "signal",
			allowedNodes: partitioned.signalReachable,
			activeIncident: null,
			sharedAcrossPhases: null,
		}

		// If a live run already opened its incident on an earlier tick, let lifecycle monitoring
		// start immediately alongside any still-pending signal-phase branches (e.g. post-notify waits).
		if (payload.mode !== "shadow") {
			const existingIncident = yield* ports.readIncident(payload.orgId, payload.runId)
			if (existingIncident !== null) {
				yield* Deferred.succeed(incidentOpenedGate, existingIncident.id)
			}
		}

		const runLifecycleSubgraph = (
			eventNode: AlertFlowNodeOf<"incident_event">,
			incident: IncidentFact,
		) => {
			const sub =
				partitioned.lifecycleSubgraphs.get(eventNode.id) ?? partitioned.reachableFrom([eventNode.id])
			const sinks = partitioned.sinksOf(sub)
			const lifecyclePhase: EvalPhase = {
				key: `lifecycle:${eventNode.id}`,
				allowedNodes: sub,
				activeIncident: incident,
				sharedAcrossPhases: partitioned.sharedAcrossPhases,
			}
			return Effect.all(
				Arr.map(sinks, (id) => evalNode(id, lifecyclePhase)),
				{ concurrency: "unbounded" },
			).pipe(Effect.asVoid)
		}

		const repeatedNodes = Arr.filter(partitioned.lifecycleNodes, (n) => n.event.type === "repeated")
		const unackNodes = Arr.filter(partitioned.lifecycleNodes, (n) => n.event.type === "unacknowledged")
		const resolvedNodes = Arr.filter(partitioned.lifecycleNodes, (n) => n.event.type === "resolved")

		// Run the signal DAG and live incident lifecycle concurrently so recovery monitoring starts
		// the moment a live action opens an incident (even if a downstream wait is still sleeping).
		const runSignalPhase = Effect.gen(function* () {
			const sinkResults = yield* Effect.all(
				Arr.map(partitioned.signalSinks, (id) => evalNode(id, signalPhase)),
				{ concurrency: "unbounded" },
			)
			const acted = Arr.some(sinkResults, (r) => r.acted)
			const openedIncidentId = Option.getOrNull(
				Arr.findFirst(
					Arr.flatMap(sinkResults, (r) => (r.incidentId === null ? [] : [r.incidentId])),
					() => true,
				),
			)
			// Signal completion to the lifecycle fiber (no-op if a live action already opened it).
			yield* Deferred.succeed(incidentOpenedGate, payload.mode === "shadow" ? null : openedIncidentId)
			return { acted, openedIncidentId }
		})

		const runLifecyclePhase = Effect.gen(function* () {
			if (payload.mode === "shadow") return
			const liveIncidentId = yield* Deferred.await(incidentOpenedGate)
			if (liveIncidentId === null) return
			const incident = yield* ports.readIncident(payload.orgId, payload.runId)
			if (incident === null) return

			// Check resolution before starting `unacknowledged` / `repeated` subgraphs so if the
			// incident resolved on this tick, `IncidentResolvedDeferred` is already settled and
			// `unacknowledged` retires its `DurableClock` immediately instead of suspending first.
			const { resolveNote, autoResolvedInTick } = yield* checkIncidentResolution(runtime)

			// Start `resolved` paths immediately when `IncidentResolvedDeferred` completes, without
			// blocking on pending `repeated` or `unacknowledged` downstream waits; still await all
			// lifecycle subgraphs before ending the run.
			const monitorAndResolve = awaitIncidentResolution(runtime, resolveNote, autoResolvedInTick).pipe(
				Effect.andThen(
					Arr.isReadonlyArrayNonEmpty(resolvedNodes)
						? Effect.all(
								Arr.map(resolvedNodes, (n) =>
									runLifecycleSubgraph(n, { ...incident, status: "resolved" }),
								),
								{ concurrency: "unbounded" },
							).pipe(Effect.asVoid)
						: Effect.void,
				),
			)

			yield* Effect.all(
				[
					...Arr.map(repeatedNodes, (n) => runLifecycleSubgraph(n, incident)),
					...Arr.map(unackNodes, (n) => runLifecycleSubgraph(n, incident)),
					monitorAndResolve,
				],
				{ concurrency: "unbounded" },
			)
		})

		const [signalOutcome] = yield* Effect.all([runSignalPhase, runLifecyclePhase], {
			concurrency: "unbounded",
		})

		return { acted: signalOutcome.acted, incidentId: signalOutcome.openedIncidentId }
	})
