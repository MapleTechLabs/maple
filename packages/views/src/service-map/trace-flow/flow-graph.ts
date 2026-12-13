import { spanStartMs } from "@maple/ui/lib/span-tree"
import type { SpanNode } from "@maple/ui/lib/types"
import { describeSpan } from "./span-category"
import { Number as Num, Array as Arr, String as Str, Option } from "effect"

// The trace flow graph: nodes and edges from a trace's spans, typed locally.

interface Node<Data, Type extends string = string> {
	id: string
	type?: Type
	position: { x: number; y: number }
	data: Data
}

interface Edge<Data> {
	id: string
	source: string
	target: string
	type?: string
	data: Data
}

export interface AggregatedDuration {
	total: number
	min: number
	max: number
	avg: number
}

export interface FlowNodeData extends Record<string, unknown> {
	span: SpanNode
	services: string[]
	isSelected: boolean
	count: number
	combinedSpans: SpanNode[]
	aggregatedDuration: AggregatedDuration
	/** Total trace duration; drives the per-card cost rail. */
	totalDurationMs: number
}

export interface FlowEdgeData extends Record<string, unknown> {
	/** Number of combined child spans this edge fans into (matches the ×N card badge). */
	count: number
	/** Total duration across the combined group, ms. */
	durationMs: number
	/** min/max across the group; both equal durationMs when count === 1. */
	minMs: number
	maxMs: number
	/** Child group's share of the whole trace, 0..1. */
	share: number
	/**
	 * Gap between parent start and earliest child start, ms. Omitted when a
	 * timestamp is unparseable, either span is missing, or the gap is negative
	 * (clock skew); never show a misleading offset.
	 */
	startOffsetMs?: number
	isError: boolean
	/** Parent or child is a synthesized missing span. */
	isMissing: boolean
	/** Category accent text token of the target span, for the label pill. */
	accentText: string
}

export type FlowNode = Node<FlowNodeData, "span">
export type FlowEdge = Edge<FlowEdgeData>

function computeStartOffsetMs(parentSpan: SpanNode, spans: SpanNode[]): number | undefined {
	const parentStart = spanStartMs(parentSpan)
	if (!Number.isFinite(parentStart)) return undefined
	let earliest = Infinity
	for (const s of spans) {
		const t = spanStartMs(s)
		if (Number.isFinite(t) && t < earliest) earliest = t
	}
	if (!Number.isFinite(earliest)) return undefined
	const offset = Num.subtract(earliest, parentStart)
	return offset >= 0 ? offset : undefined
}

function areSpansDuplicates(a: SpanNode, b: SpanNode): boolean {
	return a.spanName === b.spanName && a.serviceName === b.serviceName
}

interface CombinedNode {
	spans: Arr.NonEmptyArray<SpanNode>
	children: CombinedNode[]
}

function combineConsecutiveDuplicates(children: SpanNode[]): CombinedNode[] {
	const [first, ...rest] = children
	if (first === undefined) return []

	const result: CombinedNode[] = []
	let currentGroup: Arr.NonEmptyArray<SpanNode> = [first]

	for (const child of rest) {
		if (areSpansDuplicates(child, Arr.lastNonEmpty(currentGroup))) {
			currentGroup.push(child)
		} else {
			result.push(createCombinedNode(currentGroup))
			currentGroup = [child]
		}
	}

	result.push(createCombinedNode(currentGroup))

	return result
}

function createCombinedNode(spans: Arr.NonEmptyArray<SpanNode>): CombinedNode {
	const allChildren: SpanNode[] = []
	for (const span of spans) {
		allChildren.push(...span.children)
	}
	allChildren.sort((a, b) => Num.subtract(spanStartMs(a), spanStartMs(b)))

	const combinedChildren = combineConsecutiveDuplicates(allChildren)

	return {
		spans,
		children: combinedChildren,
	}
}

function calculateAggregatedDuration(spans: SpanNode[]): AggregatedDuration {
	let total = 0
	let min = Infinity
	let max = -Infinity
	for (const s of spans) {
		total = Num.sum(total, s.durationMs)
		if (s.durationMs < min) min = s.durationMs
		if (s.durationMs > max) max = s.durationMs
	}
	if (!Number.isFinite(min)) min = 0
	if (!Number.isFinite(max)) max = 0
	return {
		total,
		min,
		max,
		avg: spans.length > 0 ? Num.divideUnsafe(total, spans.length) : 0,
	}
}

function getCombinedNodeId(spans: Arr.NonEmptyReadonlyArray<SpanNode>): string {
	if (spans.length === 1) {
		return Arr.headNonEmpty(spans).spanId
	}
	return `combined-${Arr.join(
		Arr.map(spans, (s) => s.spanId),
		"-",
	)}`
}

function hasAnyError(spans: SpanNode[]): boolean {
	return Arr.some(spans, (s) => s.statusCode === "Error")
}

const NODE_WIDTH = 280
const NODE_HEIGHT = 56
const HORIZONTAL_SPACING = 80
const VERTICAL_SPACING = 180

/** Converts a span tree to a flow graph, combining consecutive duplicate spans. */
export function transformSpansToFlow(
	rootSpans: SpanNode[],
	services: string[],
	totalDurationMs: number,
	selectedSpanId?: string,
): { nodes: FlowNode[]; edges: FlowEdge[] } {
	const nodes: FlowNode[] = []
	const edges: FlowEdge[] = []

	const combinedRoots = combineConsecutiveDuplicates(rootSpans)

	function traverse(combinedNode: CombinedNode, parentId?: string, parentSpan?: SpanNode) {
		const { spans } = combinedNode
		const nodeId = getCombinedNodeId(spans)
		const primarySpan = Arr.headNonEmpty(spans)
		const count = spans.length
		const aggregatedDuration = calculateAggregatedDuration(spans)

		const isSelected = Arr.some(spans, (s) => s.spanId === selectedSpanId)

		nodes.push({
			id: nodeId,
			type: "span",
			position: { x: 0, y: 0 },
			data: {
				span: primarySpan,
				services,
				isSelected,
				count,
				combinedSpans: spans,
				aggregatedDuration,
				totalDurationMs,
			},
		})

		if (parentId && parentSpan) {
			const isMissing = primarySpan.isMissing === true || parentSpan.isMissing === true
			const startOffsetMs = isMissing ? undefined : computeStartOffsetMs(parentSpan, spans)
			edges.push({
				id: `${parentId}-${nodeId}`,
				source: parentId,
				target: nodeId,
				type: "flowEdge",
				data: {
					count,
					durationMs: aggregatedDuration.total,
					minMs: aggregatedDuration.min,
					maxMs: aggregatedDuration.max,
					share:
						totalDurationMs > 0
							? Num.ReducerMin.combine(
									1,
									Num.divideUnsafe(aggregatedDuration.total, totalDurationMs),
								)
							: 0,
					...Option.match(Option.fromUndefinedOr(startOffsetMs), {
						onNone: () => undefined,
						onSome: (startOffsetMs) => ({ startOffsetMs }),
					}),
					isError: hasAnyError(spans),
					isMissing,
					accentText: primarySpan.isMissing
						? "text-muted-foreground"
						: describeSpan(primarySpan).category.accent.text,
				},
			})
		}

		for (const child of combinedNode.children) {
			traverse(child, nodeId, primarySpan)
		}
	}

	for (const root of combinedRoots) {
		traverse(root)
	}

	return { nodes, edges }
}

interface LayoutNode {
	id: string
	children: LayoutNode[]
}

const MAX_LAYOUT_DEPTH = 200

function buildLayoutTree(nodes: FlowNode[], edges: FlowEdge[]): LayoutNode[] {
	const childrenMap = new Map<string, string[]>()
	const hasParent = new Set<string>()

	for (const edge of edges) {
		const children = childrenMap.get(edge.source) || []
		children.push(edge.target)
		childrenMap.set(edge.source, children)
		hasParent.add(edge.target)
	}

	const rootIds = Arr.map(
		Arr.filter(nodes, (n) => !hasParent.has(n.id)),
		(n) => n.id,
	)

	// Build tree recursively. Guard against cycles and depth blowups; both can
	// happen when telemetry contains malformed parent_span_id chains.
	const visited = new Set<string>()
	function buildNode(id: string, depth: number): LayoutNode {
		if (depth > MAX_LAYOUT_DEPTH || visited.has(id)) {
			return { id, children: [] }
		}
		visited.add(id)
		const childIds = childrenMap.get(id) || []
		return {
			id,
			children: Arr.map(childIds, (childId) => buildNode(childId, Num.increment(depth))),
		}
	}

	return Arr.map(rootIds, (id) => buildNode(id, 0))
}

/** Positions flow nodes in a top-to-bottom tree. */
export function getLayoutedElements(
	nodes: FlowNode[],
	edges: FlowEdge[],
): { nodes: FlowNode[]; edges: FlowEdge[] } {
	const nodePositions = new Map<string, { x: number; y: number }>()

	const layoutRoots = buildLayoutTree(nodes, edges)

	// Width is read for centering and child placement; cache it per subtree.
	const subtreeWidthCache = new Map<string, number>()
	function getSubtreeWidth(node: LayoutNode): number {
		const cached = subtreeWidthCache.get(node.id)
		if (cached !== undefined) return cached
		let value: number
		if (node.children.length === 0) {
			value = NODE_WIDTH
		} else {
			const childrenWidth = Arr.reduce(node.children, -HORIZONTAL_SPACING, (sum, child) =>
				Num.sum(Num.sum(sum, getSubtreeWidth(child)), HORIZONTAL_SPACING),
			)
			value = Num.ReducerMax.combine(NODE_WIDTH, childrenWidth)
		}
		subtreeWidthCache.set(node.id, value)
		return value
	}

	function positionNode(node: LayoutNode, x: number, y: number) {
		const subtreeWidth = getSubtreeWidth(node)
		const nodeX = Num.sum(x, Num.divideUnsafe(Num.subtract(subtreeWidth, NODE_WIDTH), 2))

		nodePositions.set(node.id, { x: nodeX, y })

		if (node.children.length > 0) {
			let childX = x
			const childY = Num.sum(Num.sum(y, NODE_HEIGHT), VERTICAL_SPACING)

			for (const child of node.children) {
				const childWidth = getSubtreeWidth(child)
				positionNode(child, childX, childY)
				childX = Num.sum(childX, Num.sum(childWidth, HORIZONTAL_SPACING))
			}
		}
	}

	let currentX = 0
	for (const root of layoutRoots) {
		positionNode(root, currentX, 0)
		currentX = Num.sum(currentX, Num.sum(getSubtreeWidth(root), Num.multiply(HORIZONTAL_SPACING, 2)))
	}

	const layoutedNodes = Arr.map(nodes, (node) => {
		const position = nodePositions.get(node.id) || { x: 0, y: 0 }
		return {
			...node,
			position,
		}
	})

	return { nodes: layoutedNodes, edges }
}

/** Finds a span by regular or combined flow-node ID (`combined-<spanId>-...` resolves to its first span). */
export const findSpanById = <S extends { readonly spanId: string; readonly children: ReadonlyArray<S> }>(
	rootSpans: ReadonlyArray<S>,
	spanId: string,
): S | undefined => {
	const searchId = Str.startsWith("combined-")(spanId)
		? Str.split("-")(Str.slice("combined-".length)(spanId))[0]
		: spanId
	const visit = (node: S): S | undefined =>
		node.spanId === searchId
			? node
			: Arr.reduce<S, S | undefined>(node.children, undefined, (found, child) => found ?? visit(child))
	return Arr.reduce<S, S | undefined>(rootSpans, undefined, (found, root) => found ?? visit(root))
}
