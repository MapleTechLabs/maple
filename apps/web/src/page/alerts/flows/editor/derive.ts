import { AlertFlowGraph, type AlertFlowNode, type AlertFlowPosition } from "@maple/domain/alert-flows"
import { isManagedSignalType } from "@maple/domain/http"
import type { V2AlertFlowRun } from "@maple/domain/http/v2"
import { summarizeFlow } from "@maple/alerting-core/flows"
import { Array as Arr, Option, Schema, String as Str } from "effect"
import {
	type FlowProblem,
	flowNames,
	type NamedRef,
	structuralProblems,
	unsetProblems,
} from "../shared/graph"
import { isoMs } from "../shared/kinds"
import type { Model } from "./model"

/** A node with no stored position and no layout yet sits on a plain grid. */
const gridPosition = (index: number): AlertFlowPosition => ({
	x: (index % 3) * 260,
	y: Math.floor(index / 3) * 170,
})

export const positionOf = (
	model: Pick<Model, "layout">,
	node: AlertFlowNode,
	index: number,
): AlertFlowPosition => node.position ?? model.layout[node.id] ?? gridPosition(index)

export const placedNodes = (model: Pick<Model, "graph" | "layout">) =>
	Arr.map(model.graph.nodes, (node, index) => ({ id: node.id, position: positionOf(model, node, index) }))

const sameGraph = Schema.toEquivalence(AlertFlowGraph)

/** The graph differs from the saved one: saving sends it and bumps the version. */
export const isGraphChanged = (model: Pick<Model, "graph" | "saved">): boolean =>
	model.saved === null || !sameGraph(model.graph, model.saved.graph)

const withoutPositions = (graph: AlertFlowGraph): AlertFlowGraph => ({
	nodes: Arr.map(graph.nodes, ({ position: _position, ...node }) => node),
	edges: graph.edges,
})

/**
 * The last run ran on the graph on screen: same version as saved, and no structural edit since
 * (moving a card is not one). Otherwise its marks would land on edges that did not exist.
 */
export const lastRunMatchesGraph = (model: Pick<Model, "graph" | "saved" | "lastRun">): boolean =>
	model.lastRun !== null &&
	model.saved !== null &&
	model.lastRun.version === model.saved.version &&
	sameGraph(withoutPositions(model.graph), withoutPositions(model.saved.graph))

export const isDirty = (model: Model): boolean =>
	model.saved === null
		? model.graph.nodes.length > 0
		: isGraphChanged(model) ||
			model.name !== model.saved.name ||
			model.mode !== model.saved.mode ||
			model.enabled !== model.saved.enabled

const isFresh = (model: Pick<Model, "remote" | "validationSeq">) =>
	model.remote !== null && model.remote.seq === model.validationSeq

/**
 * Every problem to show: references still to pick, then the API's issues and warnings for this
 * very graph, or the same structural checks run locally while the API answer is pending.
 */
export const problemsOf = (
	model: Pick<Model, "graph" | "remote" | "validationSeq">,
): ReadonlyArray<FlowProblem> => {
	const unset = unsetProblems(model.graph)
	if (model.remote === null || !isFresh(model)) return [...unset, ...structuralProblems(model.graph)]
	const { issues, warnings } = model.remote.result
	return [
		...unset,
		...Arr.map(issues, (issue): FlowProblem => ({
			code: issue.code,
			message: issue.message,
			nodeId: issue.node_id,
			severity: "error",
		})),
		...Arr.map(warnings, (warning): FlowProblem => ({
			code: warning.code,
			message: warning.message,
			nodeId: warning.node_id,
			severity: "warning",
		})),
	]
}

export const problemsOfNode = (problems: ReadonlyArray<FlowProblem>, nodeId: string) =>
	Arr.filter(problems, (problem) => problem.nodeId === nodeId)

export type SaveBlock = "loading" | "saving" | "unchanged" | "empty" | "unnamed" | "invalid" | null

/** Why Save is off, or `null` when it is on. */
export const saveBlock = (model: Model): SaveBlock => {
	if (model.load !== "Ready" || model.isSeedPending) return "loading"
	if (model.isSaving) return "saving"
	if (model.editingId !== null && !isDirty(model)) return "unchanged"
	if (model.graph.nodes.length === 0) return "empty"
	if (Str.trim(model.name) === "") return "unnamed"
	return Arr.some(problemsOf(model), (problem) => problem.severity === "error") ? "invalid" : null
}

// ---- Names -------------------------------------------------------------------------------------

export const ruleRefs = (
	model: Pick<Model, "rules">,
): ReadonlyArray<NamedRef & { readonly isManaged: boolean }> =>
	Arr.map(model.rules ?? [], (row) => ({
		id: row.id,
		name: row.name,
		isManaged: isManagedSignalType(row.signal_type),
	}))

export const destinationRefs = (model: Pick<Model, "destinations">): ReadonlyArray<NamedRef> =>
	Arr.map(model.destinations ?? [], (row) => ({ id: row.id, name: row.name }))

export const chainRefs = (model: Pick<Model, "chains">): ReadonlyArray<NamedRef> =>
	Arr.map(model.chains ?? [], (chain) => ({ id: chain.id, name: chain.name }))

export const namesOf = (model: Pick<Model, "rules" | "destinations" | "chains">) =>
	flowNames({ rules: ruleRefs(model), destinations: destinationRefs(model), chains: chainRefs(model) })

/** The flow as sentences, names resolved: what agents and notifications read back. */
export const summaryOf = (model: Pick<Model, "graph" | "rules" | "destinations" | "chains">): string =>
	summarizeFlow(model.graph, namesOf(model))

// ---- Last run ----------------------------------------------------------------------------------

export interface RunMarks {
	/** Each visited node's last step. */
	readonly steps: ReadonlyMap<string, V2AlertFlowRun["steps"][number]>
	/** `<node>.<port>` for every output a step left through. */
	readonly taken: ReadonlySet<string>
}

export const runMarks = (run: V2AlertFlowRun): RunMarks => ({
	steps: new Map(Arr.map(run.steps, (step) => [step.node_id, step] as const)),
	taken: new Set(
		Arr.flatMap(run.steps, (step) => (step.port === null ? [] : [`${step.node_id}.${step.port}`])),
	),
})

/** `3m 2s`, `21s`, `<1s` between two ISO times; running steps read "running". */
export const stepDuration = (startedAt: string, endedAt: string | null): string => {
	if (endedAt === null) return "running"
	const seconds = Math.max(0, Math.round((isoMs(endedAt) - isoMs(startedAt)) / 1000))
	if (seconds < 1) return "<1s"
	if (seconds < 60) return `${seconds}s`
	const minutes = Math.floor(seconds / 60)
	const rest = seconds % 60
	return rest === 0 ? `${minutes}m` : `${minutes}m ${rest}s`
}

export const OUTCOME_LABEL = {
	passed: "passed",
	waiting: "waiting",
	suppressed: "suppressed",
	sent: "sent",
	would_send: "would send",
	failed: "failed",
} as const satisfies Record<V2AlertFlowRun["steps"][number]["outcome"], string>

export const OUTCOME_TONE = {
	passed: "ok",
	waiting: "warn",
	suppressed: "muted",
	sent: "ok",
	would_send: "warn",
	failed: "crit",
} as const satisfies Record<V2AlertFlowRun["steps"][number]["outcome"], "ok" | "warn" | "crit" | "muted">

export const selectedNode = (model: Pick<Model, "graph" | "selectedId">): Option.Option<AlertFlowNode> =>
	Arr.findFirst(model.graph.nodes, (node) => node.id === model.selectedId)
