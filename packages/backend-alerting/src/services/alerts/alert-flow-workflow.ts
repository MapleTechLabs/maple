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
import {
	decideBranch,
	decideCorrelate,
	decideInvestigate,
	decideWait,
	firstHoldingGate,
	nodeById,
	parseEdge,
	predecessors,
	type FlowDiagnosisFacts,
	type FlowRunContext,
	type SignalState,
} from "@maple/alerting-core/flows"
import type {
	AlertFlowGatherItem,
	AlertFlowGraph,
	AlertFlowNode,
	AlertFlowNodeOf,
	AlertFlowStepOutcome,
} from "@maple/domain/alert-flows"
import { AlertFlowId, AlertFlowRunId, AlertRuleId, OrgId, type AlertIncidentId } from "@maple/domain/http"
import { InvestigationId } from "@maple/primitives"
import {
	Number as Num,
	Array as Arr,
	Cause,
	Clock,
	Context,
	Deferred,
	Duration,
	Effect,
	Exit,
	Option,
	Record as Rec,
	Schema,
	String as Str,
} from "effect"
import { Activity, DurableClock, DurableDeferred, Workflow, WorkflowEngine } from "effect/workflow"
import {
	CurrentWorkflowMeta,
	readDurableInterruptSignal,
	WorkflowActivityProjection,
	type StepProjectionWrite,
} from "./pg-workflow-engine"

const MINUTE = 60_000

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

// ---- Workflow schema & ports -------------------------------------------------------------------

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

export interface LoadedFlowFacts {
	readonly graph: AlertFlowGraph
	readonly flowName: string
	readonly ruleNames: ReadonlyMap<string, string>
	readonly stopReason: string | null
}

export interface SignalFacts {
	/** `signal_since` (or recent breach start within correlation window) by `${ruleId}\u0000${groupKey}`. */
	readonly signals: ReadonlyMap<string, number | null>
	readonly values: ReadonlyMap<string, { readonly value: number | null; readonly severity: string | null }>
}

export interface IncidentFact {
	readonly id: AlertIncidentId
	readonly status: string
	readonly acknowledgedAt: number | null
	readonly firstTriggeredAt: number
}

export type DiagnosisReadResult =
	| { readonly status: "pending" }
	| { readonly status: "failed" }
	| {
			readonly status: "done"
			readonly diagnosis: FlowDiagnosisFacts
			readonly landedAtMs: number
	  }

export type FlowActStepAction =
	| {
			readonly kind: "notify"
			readonly destinationIds: ReadonlyArray<AlertFlowNodeOf<"notify">["destination_ids"][number]>
	  }
	| { readonly kind: "page"; readonly chainId: AlertFlowNodeOf<"page">["escalation_chain_id"] }
	| {
			readonly kind: "status_page"
			readonly pageId: AlertFlowNodeOf<"status_page">["status_page_id"]
			readonly componentId: AlertFlowNodeOf<"status_page">["component_id"]
			readonly status: AlertFlowNodeOf<"status_page">["status"]
	  }

export interface FlowActStepOutcome {
	readonly outcome: AlertFlowStepOutcome
	readonly detail: string
	readonly incidentId: string | null
	readonly output: Record<string, unknown> | null
}

export interface AlertFlowPortsApi {
	readonly loadFlowFacts: (payload: AlertFlowWorkflowPayload) => Effect.Effect<LoadedFlowFacts | null>
	readonly readSignals: (
		payload: AlertFlowWorkflowPayload,
		ruleIds: ReadonlyArray<AlertRuleId>,
		sinceMs: number,
	) => Effect.Effect<SignalFacts>
	readonly isTriggerBreaching: (payload: AlertFlowWorkflowPayload) => Effect.Effect<boolean>
	readonly checkDeployInWindow: (
		orgId: OrgId,
		serviceName: string | null,
		withinMinutes: number,
		nowMs: number,
	) => Effect.Effect<boolean>
	readonly checkSilenced: (
		orgId: OrgId,
		ruleId: AlertRuleId,
		groupKey: string,
		nowMs: number,
	) => Effect.Effect<{ readonly silenced: boolean; readonly maintenance: boolean }>
	readonly gatherItem: (
		orgId: OrgId,
		item: AlertFlowGatherItem,
		nowMs: number,
	) => Effect.Effect<{ readonly type: string; readonly lines: ReadonlyArray<string> }>
	readonly admitInvestigation: (
		payload: AlertFlowWorkflowPayload,
		flowName: string,
		ruleName: string,
		node: AlertFlowNodeOf<"investigate">,
		context: FlowRunContext,
		nowMs: number,
	) => Effect.Effect<{ readonly investigationId: InvestigationId; readonly startedAtMs: number } | null>
	readonly kickoffInvestigation: (
		payload: AlertFlowWorkflowPayload,
		flowName: string,
		ruleName: string,
		node: AlertFlowNodeOf<"investigate">,
		context: FlowRunContext,
		investigationId: InvestigationId,
		nowMs: number,
	) => Effect.Effect<"started" | "unavailable">
	readonly readDiagnosis: (
		orgId: OrgId,
		investigationId: InvestigationId,
		node: AlertFlowNodeOf<"investigate">,
	) => Effect.Effect<DiagnosisReadResult>
	readonly act: (
		payload: AlertFlowWorkflowPayload,
		flowName: string,
		node: AlertFlowNode,
		action: FlowActStepAction,
		severity: "warning" | "critical",
		context: FlowRunContext,
		nowMs: number,
		idempotencyKey?: string,
	) => Effect.Effect<FlowActStepOutcome>
	readonly readIncident: (orgId: OrgId, runId: AlertFlowRunId) => Effect.Effect<IncidentFact | null>
	readonly countRepeatedIncidents: (
		orgId: OrgId,
		flowId: AlertFlowId,
		withinMinutes: number,
		limit: number,
		nowMs: number,
	) => Effect.Effect<number>
	readonly resolveRunIncident: (orgId: OrgId, runId: AlertFlowRunId, note: string) => Effect.Effect<void>
	/** Records a waiting step projection (best-effort, non-journaled) when a node suspends. */
	readonly noteWaitingStep: (
		orgId: OrgId,
		runId: AlertFlowRunId,
		step: StepProjectionWrite,
	) => Effect.Effect<void>
}

export class AlertFlowPorts extends Context.Service<AlertFlowPorts, AlertFlowPortsApi>()(
	"@maple/backend/alerts/AlertFlowPorts",
) {}

// ---- Internal helpers --------------------------------------------------------------------------

const signalKey = (ruleId: string, groupKey: string) => `${ruleId}\u0000${groupKey}`

const breachOf = (
	signals: SignalFacts,
	ruleId: AlertRuleId,
	groupKey: string,
	sameGroup: boolean,
): { readonly since: number; readonly key: string } | null => {
	const key = signalKey(ruleId, groupKey)
	const exact = signals.signals.get(key)
	if (exact !== undefined && exact !== null) return { since: exact, key }
	if (sameGroup) return null
	const starts = Arr.flatMap([...signals.signals.entries()], ([other, since]) =>
		Str.startsWith(`${ruleId}\u0000`)(other) && since !== null ? [{ since, key: other }] : [],
	)
	return Arr.reduce(starts, null, (earliest: { since: number; key: string } | null, start) =>
		earliest === null || start.since < earliest.since ? start : earliest,
	)
}

interface NodeContextDelta {
	readonly signals?: Readonly<Record<string, { readonly value: number | null }>>
	readonly gather?: Readonly<Record<string, { readonly count: number }>>
	readonly diagnosis?: FlowDiagnosisFacts | null
}

interface ValueProvenance {
	readonly nodeId: string
	readonly depth: number
}

interface NodeEval {
	readonly activated: boolean
	readonly takenPort: string | null
	readonly acted: boolean
	readonly incidentId: string | null
	readonly context: FlowRunContext
	readonly signalMeta: ReadonlyMap<string, ValueProvenance>
	readonly diagnosisMeta: ValueProvenance | null
}

interface EvalPhase {
	readonly key: string
	readonly allowedNodes: ReadonlySet<string>
	readonly activeIncident: IncidentFact | null
	/** Nodes reachable from more than one entry phase (signal or lifecycle); prefix activity/deferred/action keys in lifecycle phases to prevent cross-phase memo collisions. */
	readonly sharedAcrossPhases: ReadonlySet<string> | null
}

const emptySignalMeta: ReadonlyMap<string, ValueProvenance> = new Map()

const mergeUpstreamEvals = (
	base: FlowRunContext,
	upstream: ReadonlyArray<NodeEval>,
): {
	readonly context: FlowRunContext
	readonly signalMeta: ReadonlyMap<string, ValueProvenance>
	readonly diagnosisMeta: ValueProvenance | null
} => {
	const signals = { ...base.signals }
	const signalMeta = new Map<string, ValueProvenance>()
	let gather = { ...base.gather }
	let diagnosis = base.diagnosis
	let diagnosisMeta: ValueProvenance | null = null
	for (const item of upstream) {
		for (const [sigId, sigVal] of Rec.toEntries(item.context.signals)) {
			const candidate = item.signalMeta.get(sigId) ?? null
			const current = signalMeta.get(sigId) ?? null
			const shouldAdopt =
				!Rec.has(signals, sigId) ||
				(candidate !== null &&
					(current === null ||
						candidate.depth > current.depth ||
						(candidate.depth === current.depth && candidate.nodeId < current.nodeId)))
			if (shouldAdopt) {
				signals[sigId] = sigVal
				if (candidate !== null) signalMeta.set(sigId, candidate)
			}
		}
		gather = { ...gather, ...item.context.gather }
		if (item.context.diagnosis !== null) {
			const candidate = item.diagnosisMeta
			const shouldAdopt =
				diagnosis === null ||
				(candidate !== null &&
					(diagnosisMeta === null ||
						candidate.depth > diagnosisMeta.depth ||
						(candidate.depth === diagnosisMeta.depth && candidate.nodeId < diagnosisMeta.nodeId)))
			if (shouldAdopt) {
				diagnosis = item.context.diagnosis
				diagnosisMeta = candidate
			}
		}
	}
	return {
		context: {
			trigger: base.trigger,
			signals,
			gather,
			diagnosis,
		},
		signalMeta,
		diagnosisMeta,
	}
}

const applyDelta = (base: FlowRunContext, delta: NodeContextDelta): FlowRunContext => ({
	trigger: base.trigger,
	signals: delta.signals === undefined ? base.signals : { ...base.signals, ...delta.signals },
	gather: delta.gather === undefined ? base.gather : { ...base.gather, ...delta.gather },
	diagnosis: delta.diagnosis === undefined ? base.diagnosis : delta.diagnosis,
})

const currentDecisionNow = Effect.gen(function* () {
	const meta = yield* Effect.serviceOption(CurrentWorkflowMeta)
	if (Option.isSome(meta)) return meta.value.decideAt
	return yield* Clock.currentTimeMillis
})

const attachProjection = (step: StepProjectionWrite, context?: FlowRunContext) =>
	Effect.gen(function* () {
		const proj = yield* Effect.serviceOption(WorkflowActivityProjection)
		if (Option.isSome(proj)) {
			proj.value.setStep(step)
			if (context !== undefined) proj.value.setContext({ ...context })
		}
	})

const NodeActivityResultSchema = Schema.Struct({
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

const AdmitResultSchema = Schema.NullOr(
	Schema.Struct({
		investigationId: InvestigationId,
		startedAtMs: Schema.Number,
	}),
)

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
				execute: ports.resolveRunIncident(payload.orgId, payload.runId, `Resolved: ${reason}`),
			})
			// Interrupt self so the engine marks the run `cancelled` consistently.
			const engine = yield* WorkflowEngine.WorkflowEngine
			yield* engine.interrupt(AlertFlowWorkflow, executionId)
			return yield* Effect.interrupt
		}

		const graph = facts.graph
		const parsedEdges = Arr.map(graph.edges, parseEdge)
		const incomingOf = (nodeId: string) => Arr.filter(parsedEdges, (e) => e.to === nodeId)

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

		// Per-replay memoization of node evaluations, scoped by phase (`signal` vs `lifecycle:<id>`)
		// so signal-phase evaluation never caches an `incident_event` node or shared node as inactive.
		const evalCache = new Map<string, Deferred.Deferred<NodeEval>>()
		// Signaled the moment any live action opens (or replays) an incident, or with `null` once
		// the signal phase finishes without opening one.
		const incidentOpenedGate = Deferred.makeUnsafe<string | null>()

		const activityNameFor = (phase: EvalPhase, baseName: string, nodeId: string): string =>
			phase.sharedAcrossPhases !== null && phase.sharedAcrossPhases.has(nodeId)
				? `${phase.key}:${baseName}`
				: baseName

		type WorkflowNodeEnv =
			| WorkflowEngine.WorkflowEngine
			| WorkflowEngine.WorkflowInstance
			| AlertFlowPorts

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
				if (node === undefined) {
					return {
						activated: false,
						takenPort: null,
						acted: false,
						incidentId: null,
						context: baseContext,
						signalMeta: emptySignalMeta,
						diagnosisMeta: null,
					}
				}

				// Entry nodes
				if (node.kind === "signal") {
					if (node.id !== payload.triggerNodeId || phase.activeIncident !== null) {
						return {
							activated: false,
							takenPort: null,
							acted: false,
							incidentId: null,
							context: baseContext,
							signalMeta: emptySignalMeta,
							diagnosisMeta: null,
						}
					}
					const res = yield* Activity.make({
						name: `node:${node.id}`,
						success: NodeActivityResultSchema,
						execute: Effect.gen(function* () {
							const nowMs = yield* currentDecisionNow
							const detail = `${facts.ruleNames.get(node.rule_id) ?? "rule"} breached (${payload.initialContext.trigger.value ?? "no value"})`
							yield* attachProjection(
								{
									nodeId: node.id,
									port: "out",
									outcome: "passed",
									detail,
									output: null,
									startedAt: payload.startedAt,
									endedAt: nowMs,
								},
								baseContext,
							)
							return {
								port: "out",
								outcome: "passed" as const,
								detail,
								acted: false,
								incidentId: null,
							}
						}),
					})
					return {
						activated: true,
						takenPort: res.port,
						acted: false,
						incidentId: null,
						context: baseContext,
						signalMeta: emptySignalMeta,
						diagnosisMeta: null,
					}
				}

				if (node.kind === "incident_event") {
					if (phase.activeIncident === null) {
						return {
							activated: false,
							takenPort: null,
							acted: false,
							incidentId: null,
							context: baseContext,
							signalMeta: emptySignalMeta,
							diagnosisMeta: null,
						}
					}
					const fired = yield* runIncidentEventNode(node, phase.activeIncident)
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
				const incoming = Arr.filter(incomingOf(node.id), (edge) => phase.allowedNodes.has(edge.from))
				if (Arr.isReadonlyArrayEmpty(incoming)) {
					return {
						activated: false,
						takenPort: null,
						acted: false,
						incidentId: null,
						context: baseContext,
						signalMeta: emptySignalMeta,
						diagnosisMeta: null,
					}
				}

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

				return yield* runActiveNode(
					node,
					phase,
					merged.context,
					merged.signalMeta,
					merged.diagnosisMeta,
					anyUpstreamActed,
					upstreamIncidentId,
				)
			})

		const runIncidentEventNode = (
			node: AlertFlowNodeOf<"incident_event">,
			incident: IncidentFact,
		): Effect.Effect<boolean, never, WorkflowNodeEnv> =>
			Effect.gen(function* () {
				const event = node.event
				if (event.type === "resolved") {
					if (incident.status !== "resolved") return false
					yield* Activity.make({
						name: `node:${node.id}`,
						success: NodeActivityResultSchema,
						execute: Effect.gen(function* () {
							const nowMs = yield* currentDecisionNow
							yield* attachProjection({
								nodeId: node.id,
								port: "out",
								outcome: "passed",
								detail: null,
								output: null,
								startedAt: nowMs,
								endedAt: nowMs,
							})
							return {
								port: "out",
								outcome: "passed" as const,
								detail: null,
								acted: false,
								incidentId: incident.id,
							}
						}),
					})
					return true
				}
				if (event.type === "repeated") {
					const engine = yield* WorkflowEngine.WorkflowEngine
					const repDeferred = repeatedFiredDeferred(node.id)
					const alreadyFired = yield* engine.deferredResult(repDeferred)
					let firedAtMs: number
					if (Option.isSome(alreadyFired)) {
						const payloadExit = yield* alreadyFired.value
						firedAtMs = payloadExit.firedAtMs
					} else {
						const nowMs = yield* currentDecisionNow
						const count = yield* ports.countRepeatedIncidents(
							payload.orgId,
							payload.flowId,
							event.within_minutes,
							event.count,
							nowMs,
						)
						if (count < event.count) {
							// Below threshold: do NOT journal `false`; wait on incident resolution so every
							// subsequent poll/wake while the incident stays open re-checks the threshold.
							yield* DurableDeferred.await(IncidentResolvedDeferred)
							return false
						}
						// Persist the positive decision FIRST as the single durable source of truth,
						// then project the step row from it so a crash in between cannot recount or skip.
						yield* engine.deferredDone(repDeferred, {
							workflowName: AlertFlowWorkflow._tag,
							executionId,
							deferredName: repDeferred.name,
							exit: Exit.succeed({ firedAtMs: nowMs }),
						})
						firedAtMs = nowMs
					}
					yield* Activity.make({
						name: `node:${node.id}`,
						success: NodeActivityResultSchema,
						execute: Effect.gen(function* () {
							yield* attachProjection({
								nodeId: node.id,
								port: "out",
								outcome: "passed",
								detail: null,
								output: null,
								startedAt: firedAtMs,
								endedAt: firedAtMs,
							})
							return {
								port: "out",
								outcome: "passed" as const,
								detail: null,
								acted: false,
								incidentId: incident.id,
							}
						}),
					})
					return true
				}
				// event.type === "unacknowledged": race durable clock against IncidentResolvedDeferred.
				const dueAt = Num.sum(incident.firstTriggeredAt, Num.multiply(event.after_minutes, MINUTE))
				const winner = yield* DurableDeferred.raceAll({
					name: `unacked:${node.id}:race`,
					success: Schema.Literals(["due", "resolved"]),
					error: Schema.Never,
					effects: [
						DurableDeferred.await(IncidentResolvedDeferred).pipe(Effect.as("resolved" as const)),
						Effect.gen(function* () {
							const nowMs = yield* currentDecisionNow
							const remaining = Num.ReducerMax.combine(0, Num.subtract(dueAt, nowMs))
							if (remaining > 0) {
								yield* DurableClock.sleep({
									name: `unacked:${node.id}`,
									duration: Duration.millis(remaining),
								})
							}
							return "due" as const
						}),
					],
				})
				// Retire any scheduled unacknowledged clock once the race settles so waitingTokens
				// and nextWakeAt do not keep treating this node as pending after resolution wins.
				const engine = yield* WorkflowEngine.WorkflowEngine
				const unackClock = DurableClock.make({
					name: `unacked:${node.id}`,
					duration: Duration.zero,
				})
				yield* engine.deferredDone(unackClock.deferred, {
					workflowName: AlertFlowWorkflow._tag,
					executionId,
					deferredName: unackClock.deferred.name,
					exit: Exit.succeed(undefined),
				})
				if (winner === "resolved") return false
				return yield* Activity.make({
					name: `node:${node.id}:check_unack`,
					success: Schema.Boolean,
					execute: Effect.gen(function* () {
						const nowMs = yield* currentDecisionNow
						const current = yield* ports.readIncident(payload.orgId, payload.runId)
						const stillUnacked =
							current !== null && current.status === "open" && current.acknowledgedAt === null
						if (stillUnacked) {
							yield* attachProjection({
								nodeId: node.id,
								port: "out",
								outcome: "passed",
								detail: null,
								output: null,
								startedAt: nowMs,
								endedAt: nowMs,
							})
						}
						return stillUnacked
					}),
				})
			})

		const runActiveNode = (
			node: AlertFlowNode,
			phase: EvalPhase,
			context: FlowRunContext,
			upstreamSignalMeta: ReadonlyMap<string, ValueProvenance>,
			upstreamDiagnosisMeta: ValueProvenance | null,
			upstreamActed: boolean,
			upstreamIncidentId: string | null,
		): Effect.Effect<NodeEval, never, WorkflowNodeEnv> =>
			Effect.gen(function* () {
				const actName = (base: string) => activityNameFor(phase, base, node.id)
				switch (node.kind) {
					case "end": {
						const res = yield* Activity.make({
							name: actName(`node:${node.id}`),
							success: NodeActivityResultSchema,
							execute: Effect.gen(function* () {
								const nowMs = yield* currentDecisionNow
								const outcome =
									node.outcome === "suppressed"
										? ("suppressed" as const)
										: ("passed" as const)
								const detail = `stopped: ${node.outcome}`
								yield* attachProjection({
									nodeId: node.id,
									port: null,
									outcome,
									detail,
									output: null,
									startedAt: nowMs,
									endedAt: nowMs,
								})
								return { port: "", outcome, detail, acted: false, incidentId: null }
							}),
						})
						return {
							activated: true,
							takenPort: res.port,
							acted: upstreamActed,
							incidentId: upstreamIncidentId,
							context,
							signalMeta: upstreamSignalMeta,
							diagnosisMeta: upstreamDiagnosisMeta,
						}
					}

					case "correlate": {
						const corrDeferred = correlateOutcomeDeferred(node.id)
						const windowMs = Num.multiply(node.within_minutes, MINUTE)
						const deadline = Num.sum(payload.startedAt, windowMs)
						const engine = yield* WorkflowEngine.WorkflowEngine

						// Live check before suspending so each poll evaluates without writing journal noise.
						const alreadySettled = yield* engine.deferredResult(corrDeferred)
						if (Option.isNone(alreadySettled)) {
							const nowMs = yield* currentDecisionNow
							const sameGroup = Arr.isReadonlyArrayNonEmpty(node.match_groups_on)
							const sigFacts = yield* ports.readSignals(
								payload,
								signalRuleIds,
								Num.subtract(payload.startedAt, windowMs),
							)
							const inputs = Arr.flatMap(
								predecessors(graph, node.id),
								(id): ReadonlyArray<SignalState> => {
									const input = nodeById(graph, id)
									return input?.kind === "signal"
										? [
												{
													nodeId: id,
													breachedSinceMs:
														breachOf(
															sigFacts,
															input.rule_id,
															payload.groupKey,
															sameGroup,
														)?.since ?? null,
												},
											]
										: []
								},
							)
							const decision = decideCorrelate(node, inputs, payload.startedAt, nowMs)
							if (decision.kind === "take") {
								const signalsDelta: Record<string, { readonly value: number | null }> = {}
								if (decision.port === "met") {
									for (const id of predecessors(graph, node.id)) {
										const input = nodeById(graph, id)
										if (input?.kind !== "signal") continue
										const breach = breachOf(
											sigFacts,
											input.rule_id,
											payload.groupKey,
											sameGroup,
										)
										if (breach === null) {
											if (context.signals[id] === undefined)
												signalsDelta[id] = { value: null }
										} else {
											signalsDelta[id] = {
												value: sigFacts.values.get(breach.key)?.value ?? null,
											}
										}
									}
								}
								yield* engine.deferredDone(corrDeferred, {
									workflowName: AlertFlowWorkflow._tag,
									executionId,
									deferredName: corrDeferred.name,
									exit: Exit.succeed({
										port:
											decision.port === "met" ? ("met" as const) : ("not_met" as const),
										signals: signalsDelta,
									}),
								})
							} else {
								yield* ports.noteWaitingStep(payload.orgId, payload.runId, {
									nodeId: node.id,
									port: null,
									outcome: "waiting",
									detail: "waiting for the other signals",
									output: null,
									startedAt: payload.startedAt,
									endedAt: null,
								})
							}
						}

						const settledCorr = yield* engine.deferredResult(corrDeferred)
						const corrOutcome: CorrelateOutcomePayload = Option.isSome(settledCorr)
							? yield* settledCorr.value
							: yield* DurableDeferred.raceAll({
									name: `correlate:${node.id}:race`,
									success: CorrelateOutcomePayload,
									error: Schema.Never,
									effects: [
										DurableDeferred.await(corrDeferred),
										Effect.gen(function* () {
											const nowMs = yield* currentDecisionNow
											const remaining = Num.ReducerMax.combine(
												0,
												Num.subtract(deadline, nowMs),
											)
											if (remaining > 0) {
												yield* DurableClock.sleep({
													name: `correlate:${node.id}`,
													duration: Duration.millis(remaining),
												})
											}
											// Re-check once at the deadline in case the sibling signal arrived on the final tick.
											const sameGroup = Arr.isReadonlyArrayNonEmpty(
												node.match_groups_on,
											)
											const sigFacts = yield* ports.readSignals(
												payload,
												signalRuleIds,
												Num.subtract(payload.startedAt, windowMs),
											)
											const inputs = Arr.flatMap(
												predecessors(graph, node.id),
												(id): ReadonlyArray<SignalState> => {
													const input = nodeById(graph, id)
													return input?.kind === "signal"
														? [
																{
																	nodeId: id,
																	breachedSinceMs:
																		breachOf(
																			sigFacts,
																			input.rule_id,
																			payload.groupKey,
																			sameGroup,
																		)?.since ?? null,
																},
															]
														: []
												},
											)
											const finalDecision = decideCorrelate(
												node,
												inputs,
												payload.startedAt,
												deadline,
											)
											const signalsDelta: Record<
												string,
												{ readonly value: number | null }
											> = {}
											if (
												finalDecision.kind === "take" &&
												finalDecision.port === "met"
											) {
												for (const id of predecessors(graph, node.id)) {
													const input = nodeById(graph, id)
													if (input?.kind !== "signal") continue
													const breach = breachOf(
														sigFacts,
														input.rule_id,
														payload.groupKey,
														sameGroup,
													)
													if (breach === null) {
														if (context.signals[id] === undefined)
															signalsDelta[id] = { value: null }
													} else {
														signalsDelta[id] = {
															value:
																sigFacts.values.get(breach.key)?.value ??
																null,
														}
													}
												}
												return { port: "met" as const, signals: signalsDelta }
											}
											return { port: "not_met" as const, signals: {} }
										}),
									],
								})

						// Retire any scheduled correlate clock once the decision settles so waitingTokens
						// and onSuspend's 1m correlate poll do not keep treating this node as pending.
						const corrClock = DurableClock.make({
							name: `correlate:${node.id}`,
							duration: Duration.zero,
						})
						yield* engine.deferredDone(corrClock.deferred, {
							workflowName: AlertFlowWorkflow._tag,
							executionId,
							deferredName: corrClock.deferred.name,
							exit: Exit.succeed(undefined),
						})

						const nextContext = applyDelta(context, { signals: corrOutcome.signals })
						const nextSignalMeta = new Map(upstreamSignalMeta)
						for (const sigId of Rec.keys(corrOutcome.signals)) {
							nextSignalMeta.set(sigId, {
								nodeId: node.id,
								depth: Num.increment(upstreamSignalMeta.get(sigId)?.depth ?? 0),
							})
						}
						yield* Activity.make({
							name: `node:${node.id}:record`,
							success: NodeActivityResultSchema,
							execute: Effect.gen(function* () {
								const nowMs = yield* currentDecisionNow
								const outcome =
									corrOutcome.port === "met" ? ("passed" as const) : ("suppressed" as const)
								const detail =
									corrOutcome.port === "met"
										? "all signals breaching"
										: "the other signals stayed healthy"
								yield* attachProjection(
									{
										nodeId: node.id,
										port: corrOutcome.port,
										outcome,
										detail,
										output: null,
										startedAt: payload.startedAt,
										endedAt: nowMs,
									},
									nextContext,
								)
								return {
									port: corrOutcome.port,
									outcome,
									detail,
									acted: false,
									incidentId: null,
								}
							}),
						})
						return {
							activated: true,
							takenPort: corrOutcome.port,
							acted: upstreamActed,
							incidentId: upstreamIncidentId,
							context: nextContext,
							signalMeta: nextSignalMeta,
							diagnosisMeta: upstreamDiagnosisMeta,
						}
					}

					case "gate": {
						const res = yield* Activity.make({
							name: actName(`node:${node.id}`),
							success: NodeActivityResultSchema,
							execute: Effect.gen(function* () {
								const nowMs = yield* currentDecisionNow
								const deploys = yield* Effect.forEach(node.conditions, (condition) =>
									condition.type === "deploy"
										? ports
												.checkDeployInWindow(
													payload.orgId,
													condition.service_name,
													condition.within_minutes,
													nowMs,
												)
												.pipe(
													Effect.map(
														(hit) =>
															[
																`${condition.service_name ?? ""}|${condition.within_minutes}`,
																hit,
															] as const,
													),
												)
										: Effect.succeed(null),
								)
								const deployed = new Map(
									Arr.flatMap(deploys, (entry) => (entry === null ? [] : [entry])),
								)
								const needsSilence = Arr.some(
									node.conditions,
									(c) => c.type === "silence" || c.type === "maintenance",
								)
								const silence = needsSilence
									? yield* ports.checkSilenced(
											payload.orgId,
											payload.triggerRuleId,
											payload.groupKey,
											nowMs,
										)
									: { silenced: false, maintenance: false }
								const holding = firstHoldingGate(
									node,
									{
										deployInWindow: (service, within) =>
											deployed.get(`${service ?? ""}|${within}`) ?? false,
										maintenanceOpen: silence.maintenance,
										silenced: silence.silenced,
									},
									context,
									nowMs,
								)
								const port = holding === null ? "pass" : "suppressed"
								const outcome =
									holding === null ? ("passed" as const) : ("suppressed" as const)
								const detail =
									holding === null ? "no condition holds" : `held back: ${holding.type}`
								yield* attachProjection({
									nodeId: node.id,
									port,
									outcome,
									detail,
									output: null,
									startedAt: nowMs,
									endedAt: nowMs,
								})
								return { port, outcome, detail, acted: false, incidentId: null }
							}),
						})
						return {
							activated: true,
							takenPort: res.port,
							acted: upstreamActed,
							incidentId: upstreamIncidentId,
							context,
							signalMeta: upstreamSignalMeta,
							diagnosisMeta: upstreamDiagnosisMeta,
						}
					}

					case "wait": {
						const enteredAt = yield* Activity.make({
							name: actName(`wait:${node.id}:enter`),
							success: Schema.Number,
							execute: Effect.gen(function* () {
								const nowMs = yield* currentDecisionNow
								yield* attachProjection({
									nodeId: node.id,
									port: null,
									outcome: "waiting",
									detail: `waiting ${node.minutes}m`,
									output: null,
									startedAt: nowMs,
									endedAt: null,
								})
								return nowMs
							}),
						})
						const waitDeadline = Num.sum(enteredAt, Num.multiply(node.minutes, MINUTE))
						const waitNowMs = yield* currentDecisionNow
						const waitRemaining = Num.ReducerMax.combine(0, Num.subtract(waitDeadline, waitNowMs))
						if (waitRemaining > 0) {
							yield* DurableClock.sleep({
								name: actName(`wait:${node.id}`),
								duration: Duration.millis(waitRemaining),
							})
						} else {
							// Deadline already reached: retire any previously scheduled clock row so
							// `waitingTokens` and `onSuspend` do not keep treating this wait as pending.
							const waitClock = DurableClock.make({
								name: actName(`wait:${node.id}`),
								duration: Duration.zero,
							})
							const waitEngine = yield* WorkflowEngine.WorkflowEngine
							yield* waitEngine.deferredDone(waitClock.deferred, {
								workflowName: AlertFlowWorkflow._tag,
								executionId,
								deferredName: waitClock.deferred.name,
								exit: Exit.succeed(undefined),
							})
						}
						const res = yield* Activity.make({
							name: actName(`wait:${node.id}:recheck`),
							success: NodeActivityResultSchema,
							execute: Effect.gen(function* () {
								const nowMs = yield* currentDecisionNow
								const stillBreaching = node.recheck
									? yield* ports.isTriggerBreaching(payload)
									: true
								const decision = decideWait(
									node,
									enteredAt,
									Num.ReducerMax.combine(
										nowMs,
										Num.sum(enteredAt, Num.multiply(node.minutes, MINUTE)),
									),
									stillBreaching,
								)
								const port = decision.kind === "take" ? decision.port : "out"
								const outcome =
									port === "recovered" ? ("suppressed" as const) : ("passed" as const)
								const detail =
									port === "recovered" ? "recovered while waiting" : "still breaching"
								yield* attachProjection({
									nodeId: node.id,
									port,
									outcome,
									detail,
									output: null,
									startedAt: enteredAt,
									endedAt: nowMs,
								})
								return { port, outcome, detail, acted: false, incidentId: null }
							}),
						})
						return {
							activated: true,
							takenPort: res.port,
							acted: upstreamActed,
							incidentId: upstreamIncidentId,
							context,
							signalMeta: upstreamSignalMeta,
							diagnosisMeta: upstreamDiagnosisMeta,
						}
					}

					case "gather": {
						const res = yield* Activity.make({
							name: actName(`node:${node.id}`),
							success: NodeActivityResultSchema,
							execute: Effect.gen(function* () {
								const nowMs = yield* currentDecisionNow
								const items = yield* Effect.forEach(node.items, (item) =>
									ports.gatherItem(payload.orgId, item, nowMs),
								)
								const count = Arr.reduce(items, 0, (sum, item) =>
									Num.sum(sum, item.lines.length),
								)
								const gatherDelta = { [node.id]: { count } }
								const nextContext = applyDelta(context, { gather: gatherDelta })
								yield* attachProjection(
									{
										nodeId: node.id,
										port: "out",
										outcome: "passed",
										detail: `${count} items`,
										output: Rec.fromEntries(
											Arr.map(items, (item) => [item.type, item.lines] as const),
										),
										startedAt: nowMs,
										endedAt: nowMs,
									},
									nextContext,
								)
								return {
									port: "out",
									outcome: "passed" as const,
									detail: `${count} items`,
									acted: false,
									incidentId: null,
									gatherDelta,
								}
							}),
						})
						return {
							activated: true,
							takenPort: res.port,
							acted: upstreamActed,
							incidentId: upstreamIncidentId,
							context: applyDelta(context, {
								...(res.gatherDelta === undefined ? undefined : { gather: res.gatherDelta }),
							}),
							signalMeta: upstreamSignalMeta,
							diagnosisMeta: upstreamDiagnosisMeta,
						}
					}

					case "investigate": {
						const ruleName = facts.ruleNames.get(payload.triggerRuleId) ?? "an alert rule"
						const nextDiagMeta: ValueProvenance = {
							nodeId: node.id,
							depth: Num.increment(upstreamDiagnosisMeta?.depth ?? 0),
						}
						// Step 1 (transactional): admit quota & insert Investigations row once per node.
						const admitted = yield* Activity.make({
							name: actName(`inv:${node.id}:admit`),
							success: AdmitResultSchema,
							execute: Effect.gen(function* () {
								const nowMs = yield* currentDecisionNow
								const started = yield* ports.admitInvestigation(
									payload,
									facts.flowName,
									ruleName,
									node,
									context,
									nowMs,
								)
								if (started !== null) {
									yield* attachProjection({
										nodeId: node.id,
										port: null,
										outcome: "waiting",
										detail: "investigating",
										output: null,
										startedAt: nowMs,
										endedAt: null,
									})
								}
								return started
							}),
						})

						if (admitted === null) {
							const timeoutDiag: FlowDiagnosisFacts = {
								status: "timeout",
								confidence: null,
								severity: null,
								classification: null,
								headline: null,
								suspectedCause: null,
							}
							const nextContext = applyDelta(context, { diagnosis: timeoutDiag })
							yield* Activity.make({
								name: actName(`inv:${node.id}:refused`),
								success: NodeActivityResultSchema,
								execute: Effect.gen(function* () {
									const nowMs = yield* currentDecisionNow
									const detail =
										"no investigation: the daily budget or the agent was unavailable"
									yield* attachProjection(
										{
											nodeId: node.id,
											port: "timeout",
											outcome: "passed",
											detail,
											output: null,
											startedAt: nowMs,
											endedAt: nowMs,
										},
										nextContext,
									)
									return {
										port: "timeout",
										outcome: "passed" as const,
										detail,
										acted: false,
										incidentId: null,
									}
								}),
							})
							return {
								activated: true,
								takenPort: "timeout",
								acted: upstreamActed,
								incidentId: upstreamIncidentId,
								context: nextContext,
								signalMeta: upstreamSignalMeta,
								diagnosisMeta: nextDiagMeta,
							}
						}

						// Step 2 (non-transactional DO RPC): kick off the turn and inspect its result!
						const kickoff = yield* Activity.make({
							name: actName(`inv:${node.id}:kickoff`),
							success: Schema.Literals(["started", "unavailable"]),
							execute: Effect.gen(function* () {
								const nowMs = yield* currentDecisionNow
								return yield* ports.kickoffInvestigation(
									payload,
									facts.flowName,
									ruleName,
									node,
									context,
									admitted.investigationId,
									nowMs,
								)
							}),
						})

						if (kickoff === "unavailable") {
							const timeoutDiag: FlowDiagnosisFacts = {
								status: "timeout",
								confidence: null,
								severity: null,
								classification: null,
								headline: null,
								suspectedCause: null,
							}
							const nextContext = applyDelta(context, { diagnosis: timeoutDiag })
							yield* Activity.make({
								name: actName(`inv:${node.id}:unavailable`),
								success: NodeActivityResultSchema,
								execute: Effect.gen(function* () {
									const nowMs = yield* currentDecisionNow
									const detail =
										"no investigation: the daily budget or the agent was unavailable"
									yield* attachProjection(
										{
											nodeId: node.id,
											port: "timeout",
											outcome: "passed",
											detail,
											output: null,
											startedAt: admitted.startedAtMs,
											endedAt: nowMs,
										},
										nextContext,
									)
									return {
										port: "timeout",
										outcome: "passed" as const,
										detail,
										acted: false,
										incidentId: null,
									}
								}),
							})
							return {
								activated: true,
								takenPort: "timeout",
								acted: upstreamActed,
								incidentId: upstreamIncidentId,
								context: nextContext,
								signalMeta: upstreamSignalMeta,
								diagnosisMeta: nextDiagMeta,
							}
						}

						// Step 3: await diagnosis deferred raced against timeout clock (with live check before suspend).
						const invDeferred = investigationDoneDeferred(actName(node.id))
						const engine = yield* WorkflowEngine.WorkflowEngine
						const deadline = Num.sum(
							admitted.startedAtMs,
							Num.multiply(node.timeout_minutes, MINUTE),
						)
						const priorInv = yield* engine.deferredResult(invDeferred)
						if (Option.isNone(priorInv)) {
							const nowMs = yield* currentDecisionNow
							const read = yield* ports.readDiagnosis(
								payload.orgId,
								admitted.investigationId,
								node,
							)
							if (read.status === "failed") {
								yield* engine.deferredDone(invDeferred, {
									workflowName: AlertFlowWorkflow._tag,
									executionId,
									deferredName: invDeferred.name,
									exit: Exit.succeed({
										outcome: "timeout" as const,
										detail: "investigation failed to complete",
									}),
								})
							} else if (read.status === "done") {
								const decision = decideInvestigate(
									node,
									admitted.startedAtMs,
									nowMs,
									read.landedAtMs,
								)
								if (decision.kind === "take") {
									yield* engine.deferredDone(invDeferred, {
										workflowName: AlertFlowWorkflow._tag,
										executionId,
										deferredName: invDeferred.name,
										exit: Exit.succeed(
											decision.port === "diagnosis"
												? { outcome: "diagnosis" as const, diagnosis: read.diagnosis }
												: {
														outcome: "timeout" as const,
														detail: "no diagnosis in time",
													},
										),
									})
								}
							} else if (nowMs >= deadline) {
								yield* engine.deferredDone(invDeferred, {
									workflowName: AlertFlowWorkflow._tag,
									executionId,
									deferredName: invDeferred.name,
									exit: Exit.succeed({
										outcome: "timeout" as const,
										detail: "no diagnosis in time",
									}),
								})
							}
						}

						const settledInv = yield* engine.deferredResult(invDeferred)
						const invResult: InvestigationDonePayload = Option.isSome(settledInv)
							? yield* settledInv.value
							: yield* DurableDeferred.raceAll({
									name: actName(`inv:${node.id}:race`),
									success: InvestigationDonePayload,
									error: Schema.Never,
									effects: [
										DurableDeferred.await(invDeferred),
										Effect.gen(function* () {
											const nowMs = yield* currentDecisionNow
											const remaining = Num.ReducerMax.combine(
												0,
												Num.subtract(deadline, nowMs),
											)
											if (remaining > 0) {
												yield* DurableClock.sleep({
													name: actName(`investigate:${node.id}`),
													duration: Duration.millis(remaining),
												})
											}
											// Final check at the deadline: a diagnosis that landed <= deadline still wins!
											const read = yield* ports.readDiagnosis(
												payload.orgId,
												admitted.investigationId,
												node,
											)
											if (read.status === "done" && read.landedAtMs <= deadline) {
												return {
													outcome: "diagnosis" as const,
													diagnosis: read.diagnosis,
												}
											}
											return {
												outcome: "timeout" as const,
												detail: "no diagnosis in time",
											}
										}),
									],
								})

						// Retire the investigation timeout clock once settled so waitingTokens and
						// poll-ceiling scheduling no longer treat this finished investigation as pending.
						const invClock = DurableClock.make({
							name: actName(`investigate:${node.id}`),
							duration: Duration.zero,
						})
						yield* engine.deferredDone(invClock.deferred, {
							workflowName: AlertFlowWorkflow._tag,
							executionId,
							deferredName: invClock.deferred.name,
							exit: Exit.succeed(undefined),
						})

						const diagnosis: FlowDiagnosisFacts =
							invResult.outcome === "diagnosis"
								? invResult.diagnosis
								: {
										status: "timeout",
										confidence: null,
										severity: null,
										classification: null,
										headline: null,
										suspectedCause: null,
									}
						const nextContext = applyDelta(context, { diagnosis })
						const port = invResult.outcome === "diagnosis" ? "diagnosis" : "timeout"
						const detail =
							invResult.outcome === "diagnosis"
								? (invResult.diagnosis.headline ?? "diagnosis complete")
								: invResult.detail

						yield* Activity.make({
							name: actName(`inv:${node.id}:record`),
							success: NodeActivityResultSchema,
							execute: Effect.gen(function* () {
								const nowMs = yield* currentDecisionNow
								yield* attachProjection(
									{
										nodeId: node.id,
										port,
										outcome: "passed",
										detail,
										output: null,
										startedAt: admitted.startedAtMs,
										endedAt: nowMs,
									},
									nextContext,
								)
								return {
									port,
									outcome: "passed" as const,
									detail,
									acted: false,
									incidentId: null,
								}
							}),
						})
						return {
							activated: true,
							takenPort: port,
							acted: upstreamActed,
							incidentId: upstreamIncidentId,
							context: nextContext,
							signalMeta: upstreamSignalMeta,
							diagnosisMeta: nextDiagMeta,
						}
					}

					case "branch": {
						const res = yield* Activity.make({
							name: actName(`node:${node.id}`),
							success: NodeActivityResultSchema,
							execute: Effect.gen(function* () {
								const port = decideBranch(node, context)
								const nowMs = yield* currentDecisionNow
								const detail = `took ${port}`
								yield* attachProjection({
									nodeId: node.id,
									port,
									outcome: "passed",
									detail,
									output: null,
									startedAt: nowMs,
									endedAt: nowMs,
								})
								return {
									port,
									outcome: "passed" as const,
									detail,
									acted: false,
									incidentId: null,
								}
							}),
						})
						return {
							activated: true,
							takenPort: res.port,
							acted: upstreamActed,
							incidentId: upstreamIncidentId,
							context,
							signalMeta: upstreamSignalMeta,
							diagnosisMeta: upstreamDiagnosisMeta,
						}
					}

					case "notify":
					case "page":
					case "status_page": {
						const action: FlowActStepAction =
							node.kind === "notify"
								? { kind: "notify", destinationIds: node.destination_ids }
								: node.kind === "page"
									? { kind: "page", chainId: node.escalation_chain_id }
									: {
											kind: "status_page",
											pageId: node.status_page_id,
											componentId: node.component_id,
											status: node.status,
										}
						const severity = node.kind === "status_page" ? "critical" : node.severity
						const phaseActKey =
							phase.sharedAcrossPhases !== null && phase.sharedAcrossPhases.has(node.id)
								? `${phase.key}:${node.id}`
								: undefined
						const res = yield* Activity.make({
							name: actName(`act:${node.id}`),
							success: NodeActivityResultSchema,
							execute: Effect.gen(function* () {
								const nowMs = yield* currentDecisionNow
								const acted = yield* ports.act(
									payload,
									facts.flowName,
									node,
									action,
									severity,
									context,
									nowMs,
									phaseActKey,
								)
								yield* attachProjection({
									nodeId: node.id,
									port: "out",
									outcome: acted.outcome,
									detail: acted.detail,
									output: acted.output,
									startedAt: nowMs,
									endedAt: nowMs,
								})
								return {
									port: "out",
									outcome: acted.outcome,
									detail: acted.detail,
									acted: true,
									incidentId: acted.incidentId,
								}
							}),
						})

						const resolvedIncidentId = res.incidentId ?? upstreamIncidentId
						if (payload.mode !== "shadow" && resolvedIncidentId !== null) {
							yield* Deferred.succeed(incidentOpenedGate, resolvedIncidentId)
						}

						return {
							activated: true,
							takenPort: "out",
							acted: true,
							incidentId: resolvedIncidentId,
							context,
							signalMeta: upstreamSignalMeta,
							diagnosisMeta: upstreamDiagnosisMeta,
						}
					}

					case "signal":
					case "incident_event":
						return {
							activated: false,
							takenPort: null,
							acted: upstreamActed,
							incidentId: upstreamIncidentId,
							context,
							signalMeta: upstreamSignalMeta,
							diagnosisMeta: upstreamDiagnosisMeta,
						}
				}
			})

		// Partition graph into signal-reachable subgraph and incident_event lifecycle subgraphs.
		const outgoingMap = new Map<string, Array<string>>()
		for (const edge of parsedEdges) {
			const list = outgoingMap.get(edge.from) ?? []
			list.push(edge.to)
			outgoingMap.set(edge.from, list)
		}
		const reachableFrom = (roots: ReadonlyArray<string>): ReadonlySet<string> => {
			const seen = new Set<string>()
			const stack = [...roots]
			while (stack.length > 0) {
				const id = stack.pop()
				if (id === undefined || seen.has(id)) continue
				seen.add(id)
				for (const next of outgoingMap.get(id) ?? []) stack.push(next)
			}
			return seen
		}

		const signalReachable = reachableFrom([payload.triggerNodeId])
		// Sink nodes of the signal subgraph (nodes with no outgoing edges inside signalReachable).
		const signalSinks = Arr.filter([...signalReachable], (id) =>
			Arr.every(outgoingMap.get(id) ?? [], (target) => !signalReachable.has(target)),
		)
		const signalPhase: EvalPhase = {
			key: "signal",
			allowedNodes: signalReachable,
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

		const lifecycleNodes = Arr.flatMap(graph.nodes, (n) => (n.kind === "incident_event" ? [n] : []))
		const lifecycleSubgraphs = new Map<string, ReadonlySet<string>>(
			Arr.map(lifecycleNodes, (n) => [n.id, reachableFrom([n.id])] as const),
		)
		// Any node reachable from more than one entry phase (signal + lifecycle OR two distinct
		// lifecycle events like `repeated` and `resolved`) gets phase-scoped activity/deferred/action keys.
		const phaseReachCounts = new Map<string, number>()
		for (const id of signalReachable) {
			phaseReachCounts.set(id, Num.increment(phaseReachCounts.get(id) ?? 0))
		}
		for (const sub of lifecycleSubgraphs.values()) {
			for (const id of sub) {
				phaseReachCounts.set(id, Num.increment(phaseReachCounts.get(id) ?? 0))
			}
		}
		const sharedAcrossPhases = new Set<string>(
			Arr.flatMap([...phaseReachCounts.entries()], ([id, count]) => (count > 1 ? [id] : [])),
		)

		const runLifecycleSubgraph = (
			eventNode: AlertFlowNodeOf<"incident_event">,
			incident: IncidentFact,
		) => {
			const sub = lifecycleSubgraphs.get(eventNode.id) ?? reachableFrom([eventNode.id])
			const sinks = Arr.filter([...sub], (id) =>
				Arr.every(outgoingMap.get(id) ?? [], (target) => !sub.has(target)),
			)
			const lifecyclePhase: EvalPhase = {
				key: `lifecycle:${eventNode.id}`,
				allowedNodes: sub,
				activeIncident: incident,
				sharedAcrossPhases,
			}
			return Effect.all(
				Arr.map(sinks, (id) => evalNode(id, lifecyclePhase)),
				{ concurrency: "unbounded" },
			).pipe(Effect.asVoid)
		}

		const repeatedNodes = Arr.filter(lifecycleNodes, (n) => n.event.type === "repeated")
		const unackNodes = Arr.filter(lifecycleNodes, (n) => n.event.type === "unacknowledged")
		const resolvedNodes = Arr.filter(lifecycleNodes, (n) => n.event.type === "resolved")

		const checkIncidentResolution = Effect.gen(function* () {
			const engine = yield* WorkflowEngine.WorkflowEngine
			const alreadyResolved = yield* engine.deferredResult(IncidentResolvedDeferred)
			const triggerEnded = yield* engine.deferredResult(TriggerEndedDeferred)
			const resolveNote = Option.getOrElse(
				Option.flatMap(triggerEnded, (exit) =>
					Exit.isSuccess(exit) ? Option.fromNullishOr(exit.value.note) : Option.none(),
				),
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
							execute: ports.resolveRunIncident(payload.orgId, payload.runId, resolveNote),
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

		const awaitIncidentResolution = (resolveNote: string, autoResolvedInTick: boolean) =>
			Effect.gen(function* () {
				yield* DurableDeferred.await(IncidentResolvedDeferred)
				// If `IncidentResolvedDeferred` was already committed before status-page cleanup completed
				// (e.g. crash between `closeIncident` and `resolveForAlertIncident`, or a manual resolve
				// whose best-effort status-page announcement failed), durably run idempotent cleanup here
				// so linked status-page incidents are never left open.
				if (!autoResolvedInTick) {
					yield* Activity.make({
						name: "incident:ensure_cleanup",
						execute: ports.resolveRunIncident(payload.orgId, payload.runId, resolveNote),
					})
				}
			})

		// Run the signal DAG and live incident lifecycle concurrently so recovery monitoring starts
		// the moment a live action opens an incident (even if a downstream wait is still sleeping).
		const runSignalPhase = Effect.gen(function* () {
			const sinkResults = yield* Effect.all(
				Arr.map(signalSinks, (id) => evalNode(id, signalPhase)),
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
			const { resolveNote, autoResolvedInTick } = yield* checkIncidentResolution

			// Start `resolved` paths immediately when `IncidentResolvedDeferred` completes, without
			// blocking on pending `repeated` or `unacknowledged` downstream waits; still await all
			// lifecycle subgraphs before ending the run.
			const monitorAndResolve = awaitIncidentResolution(resolveNote, autoResolvedInTick).pipe(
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
