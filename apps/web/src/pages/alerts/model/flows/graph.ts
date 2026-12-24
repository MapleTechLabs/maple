import {
	type AlertFlowGraph,
	type AlertFlowNode,
	type AlertFlowNodeKind,
	type AlertFlowPosition,
	alertFlowOutputPorts,
	isAlertFlowEntryKind,
} from "@maple/domain/alert-flows"
import {
	AlertDestinationId,
	AlertRuleId,
	EscalationChainId,
	StatusPageComponentId,
	StatusPageId,
} from "@maple/primitives"
import { type FlowNames, parseEdge, validateFlowGraph } from "@maple/alerting-core/flows"
import { Number as Num, Array as Arr, Option, Schema } from "effect"

// Editing an alert flow graph on the canvas: pure operations over the domain graph. A reference
// the person has not picked yet (a signal's rule, a notify's destinations) holds the nil UUID.

const NIL = "00000000-0000-0000-0000-000000000000"
export const UNSET_RULE = Schema.decodeSync(AlertRuleId)(NIL)
export const UNSET_DESTINATION = Schema.decodeSync(AlertDestinationId)(NIL)
export const UNSET_CHAIN = Schema.decodeSync(EscalationChainId)(NIL)
export const UNSET_STATUS_PAGE = Schema.decodeSync(StatusPageId)(NIL)
export const UNSET_COMPONENT = Schema.decodeSync(StatusPageComponentId)(NIL)

export const isUnset = (id: string): boolean => id === NIL

export const EMPTY_GRAPH: AlertFlowGraph = { nodes: [], edges: [] }

/** A node of `kind` with sensible values, its references unset. */
export const defaultNode = (kind: AlertFlowNodeKind, id: string): AlertFlowNode => {
	switch (kind) {
		case "signal":
			return { id, kind, rule_id: UNSET_RULE }
		case "correlate":
			return { id, kind, mode: "all", within_minutes: 10, match_groups_on: [] }
		case "gate":
			return { id, kind, conditions: [{ type: "deploy", service_name: null, within_minutes: 15 }] }
		case "wait":
			return { id, kind, minutes: 3, recheck: true }
		case "gather":
			return { id, kind, items: [{ type: "top_failing_routes", limit: 5 }] }
		case "investigate":
			return { id, kind, timeout_minutes: 5 }
		case "branch":
			return {
				id,
				kind,
				paths: [
					{ id: "confident", when: [{ field: "diagnosis.confidence", op: "eq", value: "high" }] },
				],
			}
		case "notify":
			return { id, kind, destination_ids: [UNSET_DESTINATION], severity: "critical" }
		case "page":
			return { id, kind, escalation_chain_id: UNSET_CHAIN, severity: "critical" }
		case "status_page":
			return {
				id,
				kind,
				status_page_id: UNSET_STATUS_PAGE,
				component_id: UNSET_COMPONENT,
				status: "degraded",
			}
		case "incident_event":
			return { id, kind, event: { type: "unacknowledged", after_minutes: 15 } }
		case "end":
			return { id, kind, outcome: "done" }
	}
}

/** `kind`, or `kind_2`, `kind_3`... whichever is free. */
export const nextNodeId = (graph: AlertFlowGraph, kind: AlertFlowNodeKind): string => {
	const taken = new Set(Arr.map(graph.nodes, (node) => node.id))
	const free = (n: number): string => {
		const id = n === 1 ? kind : `${kind}_${n}`
		return taken.has(id) ? free(Num.increment(n)) : id
	}
	return free(1)
}

export const nodeOf = (graph: AlertFlowGraph, id: string): AlertFlowNode | undefined =>
	Option.getOrUndefined(Arr.findFirst(graph.nodes, (node) => node.id === id))

/** A step with no edges; `position` pins it, and without one the layout places it. */
export const addNode = (
	graph: AlertFlowGraph,
	kind: AlertFlowNodeKind,
	position?: AlertFlowPosition,
): { readonly graph: AlertFlowGraph; readonly id: string } => {
	const id = nextNodeId(graph, kind)
	const node = position === undefined ? defaultNode(kind, id) : { ...defaultNode(kind, id), position }
	return { graph: { ...graph, nodes: Arr.append(graph.nodes, node) }, id }
}

/** Where a new step goes: after `nodeId`'s `port`, or with `before` on the edge into that node. */
export interface StepAnchor {
	readonly nodeId: string
	readonly port: string
	readonly before: string | null
}

/** Nothing connects into an entry kind, and a step put on an edge needs an output to carry on. */
export const canPlaceAt = (kind: AlertFlowNodeKind, anchor: StepAnchor | null): boolean =>
	anchor === null ||
	(!isAlertFlowEntryKind(kind) &&
		(anchor.before === null || alertFlowOutputPorts(defaultNode(kind, kind)).length > 0))

/** `<node>.<port>` for every output an edge leaves through. */
export const wiredPorts = (graph: AlertFlowGraph): ReadonlySet<string> =>
	new Set(
		Arr.map(graph.edges, (edge) => {
			const parsed = parseEdge(edge)
			return `${parsed.from}.${parsed.port}`
		}),
	)

/**
 * Adds a `kind` step wired from the anchor's output. On an edge it takes the edge's place: its
 * first output carries on to the old target. `undefined` when the kind cannot sit there.
 */
export const addNodeAt = (
	graph: AlertFlowGraph,
	kind: AlertFlowNodeKind,
	anchor: StepAnchor,
	position?: AlertFlowPosition,
): { readonly graph: AlertFlowGraph; readonly id: string } | undefined => {
	const source = nodeOf(graph, anchor.nodeId)
	if (source === undefined || !canPlaceAt(kind, anchor)) return undefined
	if (!Arr.contains(alertFlowOutputPorts(source), anchor.port)) return undefined
	const id = nextNodeId(graph, kind)
	const bare = defaultNode(kind, id)
	const node: AlertFlowNode = position === undefined ? bare : { ...bare, position }
	const into = { from: edgeFrom(source, anchor.port), to: id }
	const onward = Arr.head(alertFlowOutputPorts(node))
	const isReplaced = (edge: AlertFlowGraph["edges"][number]) => {
		const parsed = parseEdge(edge)
		return parsed.from === anchor.nodeId && parsed.port === anchor.port && parsed.to === anchor.before
	}
	const edges =
		anchor.before === null || Option.isNone(onward) || !Arr.some(graph.edges, isReplaced)
			? Arr.append(graph.edges, into)
			: Arr.flatMap(graph.edges, (edge) =>
					isReplaced(edge) ? [into, { from: edgeFrom(node, onward.value), to: edge.to }] : [edge],
				)
	// The new step follows its source in the list, so the layout and the outline read in order.
	const nodes = Arr.flatMap(graph.nodes, (existing) =>
		existing.id === source.id ? [existing, node] : [existing],
	)
	return { graph: { nodes, edges }, id }
}

/** Moves `fromId` and every placed step downstream of it by `dy`, making room above it. */
export const shiftDownstream = (graph: AlertFlowGraph, fromId: string, dy: number): AlertFlowGraph => {
	const reach = (pending: ReadonlyArray<string>, seen: ReadonlySet<string>): ReadonlySet<string> => {
		const next = Arr.filter(pending, (id) => !seen.has(id))
		if (!Arr.isReadonlyArrayNonEmpty(next)) return seen
		const grown = new Set([...seen, ...next])
		return reach(
			Arr.flatMap(graph.edges, (edge) => {
				const parsed = parseEdge(edge)
				return Arr.contains(next, parsed.from) ? [parsed.to] : []
			}),
			grown,
		)
	}
	const moved = reach([fromId], new Set())
	return {
		...graph,
		nodes: Arr.map(graph.nodes, (node) =>
			moved.has(node.id) && node.position !== undefined
				? { ...node, position: { x: node.position.x, y: Num.sum(node.position.y, dy) } }
				: node,
		),
	}
}

/** Removes the node and every edge into or out of it. */
export const removeNode = (graph: AlertFlowGraph, id: string): AlertFlowGraph => ({
	nodes: Arr.filter(graph.nodes, (node) => node.id !== id),
	edges: Arr.filter(graph.edges, (edge) => {
		const parsed = parseEdge(edge)
		return parsed.from !== id && parsed.to !== id
	}),
})

/** Replaces the node with its id; edges from outputs it no longer has are dropped. */
export const replaceNode = (graph: AlertFlowGraph, next: AlertFlowNode): AlertFlowGraph => {
	const ports = new Set(alertFlowOutputPorts(next))
	return {
		nodes: Arr.map(graph.nodes, (node) => (node.id === next.id ? next : node)),
		edges: Arr.filter(graph.edges, (edge) => {
			const parsed = parseEdge(edge)
			return parsed.from !== next.id || ports.has(parsed.port)
		}),
	}
}

/** Re-points edges leaving `nodeId` through `from` to leave through `to` (a renamed branch path). */
export const renamePort = (
	graph: AlertFlowGraph,
	nodeId: string,
	from: string,
	to: string,
): AlertFlowGraph => ({
	...graph,
	edges: Arr.map(graph.edges, (edge) => {
		const parsed = parseEdge(edge)
		return parsed.from === nodeId && parsed.port === from ? { ...edge, from: `${nodeId}.${to}` } : edge
	}),
})

export const moveNode = (graph: AlertFlowGraph, id: string, position: AlertFlowPosition): AlertFlowGraph => ({
	...graph,
	nodes: Arr.map(graph.nodes, (node) => (node.id === id ? { ...node, position } : node)),
})

/** `<node>.<port>`, or the bare id for a node whose only output is `out`. */
export const edgeFrom = (node: AlertFlowNode, port: string): string => {
	const ports = alertFlowOutputPorts(node)
	return ports.length === 1 && port === "out" ? node.id : `${node.id}.${port}`
}

export type ConnectRefusal = "self" | "entry_target" | "unknown" | "duplicate"

/** Adds the edge `source.port -> target`, or says why it cannot be drawn. */
export const connect = (
	graph: AlertFlowGraph,
	source: string,
	port: string | null,
	target: string,
):
	| { readonly _tag: "Connected"; readonly graph: AlertFlowGraph }
	| { readonly _tag: "Refused"; readonly reason: ConnectRefusal } => {
	const from = nodeOf(graph, source)
	const to = nodeOf(graph, target)
	if (from === undefined || to === undefined) return { _tag: "Refused", reason: "unknown" }
	if (source === target) return { _tag: "Refused", reason: "self" }
	if (isAlertFlowEntryKind(to.kind)) return { _tag: "Refused", reason: "entry_target" }
	const ports = alertFlowOutputPorts(from)
	const outPort = port ?? ports[0]
	if (outPort === undefined || !Arr.contains(ports, outPort)) return { _tag: "Refused", reason: "unknown" }
	const isDuplicate = Arr.some(graph.edges, (edge) => {
		const parsed = parseEdge(edge)
		return parsed.from === source && parsed.port === outPort && parsed.to === target
	})
	if (isDuplicate) return { _tag: "Refused", reason: "duplicate" }
	return {
		_tag: "Connected",
		graph: { ...graph, edges: Arr.append(graph.edges, { from: edgeFrom(from, outPort), to: target }) },
	}
}

export const REFUSAL_TEXT = {
	self: "A node can't connect to itself",
	entry_target: "Signals and incident events start paths, so nothing connects into them",
	unknown: "That output no longer exists",
	duplicate: "Those two are already connected",
} as const satisfies Record<ConnectRefusal, string>

// ---- Problems ----------------------------------------------------------------------------------

export interface FlowProblem {
	readonly code: string
	readonly message: string
	readonly nodeId: string | null
	readonly severity: "error" | "warning"
}

/** References still to pick: what keeps the graph from being sent to the API at all. */
export const unsetProblems = (graph: AlertFlowGraph): ReadonlyArray<FlowProblem> =>
	Arr.flatMap(graph.nodes, (node): ReadonlyArray<FlowProblem> => {
		const problem = (message: string): FlowProblem => ({
			code: "unset_reference",
			message,
			nodeId: node.id,
			severity: "error",
		})
		switch (node.kind) {
			case "signal":
				return isUnset(node.rule_id) ? [problem("Pick the rule this signal follows")] : []
			case "notify":
				return Arr.every(node.destination_ids, isUnset)
					? [problem("Pick at least one destination")]
					: []
			case "page":
				return isUnset(node.escalation_chain_id) ? [problem("Pick an escalation chain")] : []
			case "status_page":
				return isUnset(node.status_page_id) || isUnset(node.component_id)
					? [problem("Pick a status page and its component")]
					: []
			default:
				return []
		}
	})

/** Every step has what it needs: only such a graph can be validated or replayed by the API. */
export const isGraphComplete = (graph: AlertFlowGraph): boolean =>
	graph.nodes.length > 0 && unsetProblems(graph).length === 0

/** The structural checks the API runs too, answered locally while the API call is pending. */
export const structuralProblems = (graph: AlertFlowGraph): ReadonlyArray<FlowProblem> => {
	if (graph.nodes.length === 0) return []
	const validation = validateFlowGraph(graph)
	return [
		...Arr.map(validation.issues, (issue): FlowProblem => ({
			code: issue.code,
			message: issue.message,
			nodeId: issue.nodeId ?? null,
			severity: "error",
		})),
		...Arr.map(validation.warnings, (warning): FlowProblem => ({
			code: warning.code,
			message: warning.message,
			nodeId: warning.nodeId ?? null,
			severity: "warning",
		})),
	]
}

/** The graph with unset destinations dropped, as the API reads it. */
export const withoutUnset = (graph: AlertFlowGraph): AlertFlowGraph => ({
	...graph,
	nodes: Arr.map(graph.nodes, (node) => {
		if (node.kind !== "notify") return node
		const picked = Arr.filter(node.destination_ids, (id) => !isUnset(id))
		return Arr.isReadonlyArrayNonEmpty(picked) ? { ...node, destination_ids: picked } : node
	}),
})

// ---- Names -------------------------------------------------------------------------------------

export interface NamedRef {
	readonly id: string
	readonly name: string
}

const lookup =
	(refs: ReadonlyArray<NamedRef>, unset: string) =>
	(id: string): string | undefined =>
		isUnset(id)
			? unset
			: Option.getOrUndefined(
					Option.map(
						Arr.findFirst(refs, (ref) => ref.id === id),
						(ref) => ref.name,
					),
				)

/** How `describeNode` names references, from the lists the editor holds. */
export const flowNames = (lists: {
	readonly rules: ReadonlyArray<NamedRef>
	readonly destinations: ReadonlyArray<NamedRef>
	readonly chains: ReadonlyArray<NamedRef>
}): FlowNames => ({
	rule: lookup(lists.rules, "a rule to pick"),
	destination: lookup(lists.destinations, "a destination to pick"),
	chain: lookup(lists.chains, "a chain to pick"),
})
