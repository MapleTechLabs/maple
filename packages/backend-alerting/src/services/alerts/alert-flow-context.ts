/**
 * Pure context/provenance helpers, graph partitioning, and typed execution context shared by
 * `AlertFlowWorkflow` node evaluators.
 */
import { parseEdge, type FlowDiagnosisFacts, type FlowRunContext } from "@maple/alerting-core/flows"
import type { AlertFlowGraph, AlertFlowNodeOf } from "@maple/domain/alert-flows"
import type { AlertRuleId } from "@maple/domain/http"
import {
	Array as Arr,
	Clock,
	type Deferred,
	Effect,
	Number as Num,
	Option,
	Record as Rec,
	String as Str,
} from "effect"
import type { WorkflowEngine } from "effect/workflow"
import type { AlertFlowWorkflowPayload } from "./alert-flow-deferreds"
import type {
	AlertFlowPorts,
	AlertFlowPortsApi,
	IncidentFact,
	LoadedFlowFacts,
	SignalFacts,
} from "./alert-flow-ports"
import {
	CurrentWorkflowMeta,
	WorkflowActivityProjection,
	type StepProjectionWrite,
} from "./pg-workflow-engine"

export const MINUTE = 60_000

export const signalKey = (ruleId: string, groupKey: string) => `${ruleId}\u0000${groupKey}`

export const breachOf = (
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

export interface NodeContextDelta {
	readonly signals?: Readonly<Record<string, { readonly value: number | null }>>
	readonly gather?: Readonly<Record<string, { readonly count: number }>>
	readonly diagnosis?: FlowDiagnosisFacts | null
}

export interface ValueProvenance {
	readonly nodeId: string
	readonly depth: number
}

export interface NodeEval {
	readonly activated: boolean
	readonly takenPort: string | null
	readonly acted: boolean
	readonly incidentId: string | null
	readonly context: FlowRunContext
	readonly signalMeta: ReadonlyMap<string, ValueProvenance>
	readonly diagnosisMeta: ValueProvenance | null
}

export interface EvalPhase {
	readonly key: string
	readonly allowedNodes: ReadonlySet<string>
	readonly activeIncident: IncidentFact | null
	/** Nodes reachable from more than one entry phase (signal or lifecycle); prefix activity/deferred/action keys in lifecycle phases to prevent cross-phase memo collisions. */
	readonly sharedAcrossPhases: ReadonlySet<string> | null
}

export type WorkflowNodeEnv = WorkflowEngine.WorkflowEngine | WorkflowEngine.WorkflowInstance | AlertFlowPorts

/** Per-execution immutable context passed explicitly to workflow node evaluators. */
export interface WorkflowRuntimeContext {
	readonly payload: AlertFlowWorkflowPayload
	readonly executionId: string
	readonly facts: LoadedFlowFacts
	readonly graph: AlertFlowGraph
	readonly signalRuleIds: ReadonlyArray<AlertRuleId>
	readonly ports: AlertFlowPortsApi
	readonly incidentOpenedGate: Deferred.Deferred<string | null>
}

/** Per-node upstream-merged inputs for active node evaluation. */
export interface ActiveNodeInput {
	readonly phase: EvalPhase
	readonly context: FlowRunContext
	readonly upstreamSignalMeta: ReadonlyMap<string, ValueProvenance>
	readonly upstreamDiagnosisMeta: ValueProvenance | null
	readonly upstreamActed: boolean
	readonly upstreamIncidentId: string | null
}

export const emptySignalMeta: ReadonlyMap<string, ValueProvenance> = new Map()

export const inactiveNodeEval = (context: FlowRunContext): NodeEval => ({
	activated: false,
	takenPort: null,
	acted: false,
	incidentId: null,
	context,
	signalMeta: emptySignalMeta,
	diagnosisMeta: null,
})

export const mergeUpstreamEvals = (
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

export const applyDelta = (base: FlowRunContext, delta: NodeContextDelta): FlowRunContext => ({
	trigger: base.trigger,
	signals: delta.signals === undefined ? base.signals : { ...base.signals, ...delta.signals },
	gather: delta.gather === undefined ? base.gather : { ...base.gather, ...delta.gather },
	diagnosis: delta.diagnosis === undefined ? base.diagnosis : delta.diagnosis,
})

export const activityNameFor = (phase: EvalPhase, baseName: string, nodeId: string): string =>
	phase.sharedAcrossPhases !== null && phase.sharedAcrossPhases.has(nodeId)
		? `${phase.key}:${baseName}`
		: baseName

export const currentDecisionNow = Effect.gen(function* () {
	const meta = yield* Effect.serviceOption(CurrentWorkflowMeta)
	if (Option.isSome(meta)) return meta.value.decideAt
	return yield* Clock.currentTimeMillis
})

export const attachProjection = (step: StepProjectionWrite, context?: FlowRunContext) =>
	Effect.gen(function* () {
		const proj = yield* Effect.serviceOption(WorkflowActivityProjection)
		if (Option.isSome(proj)) {
			proj.value.setStep(step)
			if (context !== undefined) proj.value.setContext({ ...context })
		}
	})

export interface PartitionedFlowGraph {
	readonly incomingOf: (nodeId: string) => ReadonlyArray<ReturnType<typeof parseEdge>>
	readonly signalReachable: ReadonlySet<string>
	readonly signalSinks: ReadonlyArray<string>
	readonly lifecycleNodes: ReadonlyArray<AlertFlowNodeOf<"incident_event">>
	readonly lifecycleSubgraphs: ReadonlyMap<string, ReadonlySet<string>>
	readonly sharedAcrossPhases: ReadonlySet<string>
	readonly sinksOf: (nodes: ReadonlySet<string>) => ReadonlyArray<string>
	readonly reachableFrom: (roots: ReadonlyArray<string>) => ReadonlySet<string>
}

/** Partitions a flow graph into the signal-reachable subgraph and `incident_event` lifecycle subgraphs. */
export const partitionFlowGraph = (graph: AlertFlowGraph, triggerNodeId: string): PartitionedFlowGraph => {
	const parsedEdges = Arr.map(graph.edges, parseEdge)
	const incomingOf = (nodeId: string) => Arr.filter(parsedEdges, (e) => e.to === nodeId)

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

	const sinksOf = (nodes: ReadonlySet<string>): ReadonlyArray<string> =>
		Arr.filter([...nodes], (id) => Arr.every(outgoingMap.get(id) ?? [], (target) => !nodes.has(target)))

	const signalReachable = reachableFrom([triggerNodeId])
	const signalSinks = sinksOf(signalReachable)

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

	return {
		incomingOf,
		signalReachable,
		signalSinks,
		lifecycleNodes,
		lifecycleSubgraphs,
		sharedAcrossPhases,
		sinksOf,
		reachableFrom,
	}
}
