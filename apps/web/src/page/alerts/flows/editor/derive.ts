import {
	ALERT_FLOW_NODE_KINDS,
	AlertFlowGraph,
	type AlertFlowNode,
	type AlertFlowNodeKind,
	type AlertFlowPosition,
	alertFlowOutputPorts,
} from "@maple/domain/alert-flows"
import { isManagedSignalType } from "@maple/domain/http"
import type { V2AlertFlowRun } from "@maple/domain/http/v2"
import { describeNode, parseEdge, summarizeFlow } from "@maple/alerting-core/flows"
import { Array as Arr, Option, Order, Schema, String as Str } from "effect"
import {
	canPlaceAt,
	type FlowProblem,
	flowNames,
	type NamedRef,
	structuralProblems,
	unsetProblems,
} from "../shared/graph"
import { isoMs, KIND_META, STEP_GROUPS } from "../shared/kinds"
import type { Model, StepPicker } from "./model"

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

export const sameGraph = Schema.toEquivalence(AlertFlowGraph)

/** A step as people read it: its kind's name ("Notify"), not its id. */
export const stepName = (graph: AlertFlowGraph, nodeId: string): string =>
	Option.match(
		Arr.findFirst(graph.nodes, (node) => node.id === nodeId),
		{ onNone: () => nodeId, onSome: (node) => KIND_META[node.kind].palette },
	)

/** An inspector input's id: the node's id, then the field. */
export const fieldId = (nodeId: string, field: string): string => `flow-node-${nodeId}-${field}`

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

/**
 * What a step does, read after its label: "Unless" then "Checkout deployed in the last 15m".
 * The sentence's own leading label is dropped so the card does not say it twice.
 */
export const clauseOf = (
	node: AlertFlowNode,
	model: Pick<Model, "rules" | "destinations" | "chains">,
): string => {
	const text = describeNode(node, namesOf(model))
	const label = KIND_META[node.kind].label
	const rest = Str.startsWith(Str.toLowerCase(label))(Str.toLowerCase(text))
		? Str.trim(Str.replace(/^[\s,:]+/, "")(Str.slice(label.length)(text)))
		: text
	return Str.capitalize(rest === "" ? text : rest)
}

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

// ---- Step picker -------------------------------------------------------------------------------

/** The kinds the picker lists, in its sections' order: those its anchor takes and its search matches. */
export const pickerKinds = (picker: StepPicker): ReadonlyArray<AlertFlowNodeKind> => {
	const query = Str.toLowerCase(Str.trim(picker.query))
	return Arr.flatMap(STEP_GROUPS, (group) =>
		Arr.filter(ALERT_FLOW_NODE_KINDS, (kind) => {
			const meta = KIND_META[kind]
			if (meta.group !== group.id || !canPlaceAt(kind, picker.anchor)) return false
			return (
				query === "" ||
				Arr.some([meta.palette, meta.label, meta.hint], (text) =>
					Str.includes(query)(Str.toLowerCase(text)),
				)
			)
		}),
	)
}

/** How well a step's name answers the query: exact, a prefix, inside it, or only its description. */
const matchRank = (kind: AlertFlowNodeKind, query: string): number => {
	const meta = KIND_META[kind]
	const names = Arr.map([meta.palette, meta.label], Str.toLowerCase)
	if (Arr.contains(names, query)) return 0
	if (Arr.some(names, Str.startsWith(query))) return 1
	if (Arr.some(names, Str.includes(query))) return 2
	return 3
}

/** What Enter picks: the best name match ("end" is End, not Notify, whose hint "sends"). */
export const bestPickerKind = (picker: StepPicker): Option.Option<AlertFlowNodeKind> => {
	const query = Str.toLowerCase(Str.trim(picker.query))
	const kinds = pickerKinds(picker)
	return query === ""
		? Arr.head(kinds)
		: Arr.head(
				Arr.sort(
					kinds,
					Order.mapInput(Order.Number, (kind: AlertFlowNodeKind) => matchRank(kind, query)),
				),
			)
}

// ---- Outline -----------------------------------------------------------------------------------

export interface OutlineRow {
	readonly nodeId: string
	/** How many decisions sit above this step. */
	readonly depth: number
	/** The output of the deciding step this one hangs from. */
	readonly via: string | null
}

interface OutlineWalk {
	readonly rows: ReadonlyArray<OutlineRow>
	readonly arrived: ReadonlyMap<string, number>
}

/**
 * The flow top to bottom, one row per step. A step several paths join shows once, after the
 * last of them, and steps under a decision indent one level.
 */
export const outlineOf = (graph: AlertFlowGraph): ReadonlyArray<OutlineRow> => {
	const edges = Arr.map(graph.edges, parseEdge)
	const incoming = (id: string) => Arr.filter(edges, (edge) => edge.to === id).length
	const visit = (
		walk: OutlineWalk,
		node: AlertFlowNode,
		depth: number,
		via: string | null,
	): OutlineWalk => {
		const arrivals = (walk.arrived.get(node.id) ?? 0) + 1
		const arrived = new Map([...walk.arrived, [node.id, arrivals] as const])
		if (arrivals < incoming(node.id)) return { rows: walk.rows, arrived }
		const ports = alertFlowOutputPorts(node)
		const isDecision = ports.length > 1
		return Arr.reduce(
			Arr.flatMap(ports, (port) =>
				Arr.filter(edges, (edge) => edge.from === node.id && edge.port === port),
			),
			{ rows: Arr.append(walk.rows, { nodeId: node.id, depth, via }), arrived },
			(next: OutlineWalk, edge) =>
				Option.match(
					Arr.findFirst(graph.nodes, (candidate) => candidate.id === edge.to),
					{
						onNone: () => next,
						onSome: (child) =>
							visit(next, child, isDecision ? depth + 1 : depth, isDecision ? edge.port : null),
					},
				),
		)
	}
	const walked = Arr.reduce(
		Arr.filter(graph.nodes, (node) => incoming(node.id) === 0),
		{ rows: [], arrived: new Map() } satisfies OutlineWalk,
		(walk: OutlineWalk, root) => visit(walk, root, 0, null),
	)
	const listed = new Set(Arr.map(walked.rows, (row) => row.nodeId))
	// A step no path reaches from a start (a loop) still gets a row.
	return [
		...walked.rows,
		...Arr.flatMap(graph.nodes, (node) =>
			listed.has(node.id) ? [] : [{ nodeId: node.id, depth: 0, via: null }],
		),
	]
}
