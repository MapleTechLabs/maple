import type { AiSessionSpan } from "@maple/domain/http"
import {
	type AiSpanCategory,
	classifyAiSpan,
	isLlmCall,
	type SessionTurn,
	spanEndMs,
	spanFailed,
	spanModel,
	spanStartMs,
	spanTokenBuckets,
} from "@maple/agent-sessions"
import { filterSpans, isDelegation, shortTarget } from "../model/kit/span-filters"
import { formatDuration, formatNumber } from "@maple/ui/lib/format"
import { Number as Num, Array as Arr, Option } from "effect"

export const NODE_WIDTH = 148
export const NODE_HEIGHT = 52
const COLUMN_GAP = 48
const STACK_GAP = 10
const LANE_GAP = 40
const LANE_LABEL_WIDTH = 120
export const CANVAS_PADDING = 20
const MAX_COLUMNS = 8
const WRAP_GAP = 24
export const MIN_ZOOM = 0.5
export const MAX_ZOOM = 1.5
const PAN_MARGIN = 400

export type FlowNode = Readonly<{
	key: string
	span: AiSessionSpan
	category: AiSpanCategory
	title: string
	subtitle: string
	isErrored: boolean
	count: number
	x: number
	y: number
}>

export type FlowLane = Readonly<{
	turn: SessionTurn
	nodes: ReadonlyArray<FlowNode>
	edges: ReadonlyArray<readonly [FlowNode, FlowNode]>
	height: number
}>

type FlowGroup = Readonly<{ spans: ReadonlyArray<AiSessionSpan>; parentSpanId: string | undefined }>

/** Every span above this one, nearest first; a parent cycle stops the walk. */
const ancestors = (
	span: AiSessionSpan,
	byId: ReadonlyMap<string, AiSessionSpan>,
): ReadonlyArray<AiSessionSpan> => {
	const walk = (
		parent: AiSessionSpan | undefined,
		seen: ReadonlySet<string>,
	): ReadonlyArray<AiSessionSpan> =>
		parent === undefined || seen.has(parent.spanId)
			? []
			: [parent, ...walk(byId.get(parent.parentSpanId), new Set([...seen, parent.spanId]))]
	return walk(byId.get(span.parentSpanId), new Set([span.spanId]))
}

/** The spans worth a node: the anchor, leaf work and real delegations, under their nearest drawn ancestor. */
const flowSpans = (turn: SessionTurn, query: string, agentSpansOnly: boolean): ReadonlyArray<FlowGroup> => {
	const byId = new Map(Arr.map(turn.spans, (span) => [span.spanId, span]))
	const candidates = Arr.filter(filterSpans(turn.spans, query, agentSpansOnly), (span) => {
		const category = classifyAiSpan(span)
		if (category === "other") return false
		if (span.spanId === turn.anchor.spanId) return true
		return category === "agent" ? isDelegation(span, byId) : true
	})
	const wrappers = new Set(
		Arr.flatMap(candidates, (span) => {
			const category = classifyAiSpan(span)
			return Arr.map(
				Arr.filter(ancestors(span, byId), (ancestor) => classifyAiSpan(ancestor) === category),
				(ancestor) => ancestor.spanId,
			)
		}),
	)
	const survivors = Arr.filter(
		candidates,
		(span) => classifyAiSpan(span) === "agent" || !wrappers.has(span.spanId),
	)
	const surviving = new Set(Arr.map(survivors, (span) => span.spanId))
	return Arr.map(survivors, (span) => ({
		spans: [span],
		parentSpanId: Option.getOrUndefined(
			Option.map(
				Arr.findFirst(ancestors(span, byId), (ancestor) => surviving.has(ancestor.spanId)),
				(ancestor) => ancestor.spanId,
			),
		),
	}))
}

const nodeTitle = (span: AiSessionSpan): string => span.genAi.toolName ?? span.spanName
const mergeKey = (span: AiSessionSpan): string => `${classifyAiSpan(span)}:${nodeTitle(span)}`

/** Runs of identical calls under the same parent become one node. */
const mergeConsecutive = (groups: ReadonlyArray<FlowGroup>): ReadonlyArray<FlowGroup> =>
	Arr.reduce<FlowGroup, ReadonlyArray<FlowGroup>>(groups, [], (merged, group) => {
		const current = merged.at(-1)
		const lead = current?.spans[0]
		const first = group.spans[0]
		return current !== undefined &&
			lead !== undefined &&
			first !== undefined &&
			current.parentSpanId === group.parentSpanId &&
			mergeKey(lead) === mergeKey(first)
			? [...merged.slice(0, -1), { ...current, spans: [...current.spans, ...group.spans] }]
			: [...merged, group]
	})

const groupStartMs = (group: FlowGroup): number => {
	const first = group.spans[0]
	return first === undefined ? 0 : spanStartMs(first)
}
const groupEndMs = (group: FlowGroup): number => Num.ReducerMax.combineAll(Arr.map(group.spans, spanEndMs))

/**
 * Columns from the parent relation: a group follows its parent's column; overlapping siblings
 * share a column, sequential ones take successive columns. Groups arrive in start order.
 */
const assignColumns = (groups: ReadonlyArray<FlowGroup>): ReadonlyArray<ReadonlyArray<FlowGroup>> => {
	const indexById = new Map(
		Arr.flatMap(groups, (group, index) =>
			Arr.map(group.spans, (member) => [member.spanId, index] as const),
		),
	)
	const open = new Map<number, { column: number; endMs: number }>()
	const columns: Array<Array<FlowGroup>> = []
	Arr.forEach(groups, (group) => {
		const parent = group.parentSpanId === undefined ? -1 : (indexById.get(group.parentSpanId) ?? -1)
		const sibling = open.get(parent)
		const column = Option.getOrUndefined(
			Option.map(Option.fromUndefinedOr(sibling), (sibling) => columns[sibling.column]),
		)
		if (sibling !== undefined && column !== undefined && groupStartMs(group) < sibling.endMs) {
			column.push(group)
			sibling.endMs = Num.ReducerMax.combine(sibling.endMs, groupEndMs(group))
		} else {
			open.set(parent, { column: columns.length, endMs: groupEndMs(group) })
			columns.push([group])
		}
	})
	return columns
}

const nodeSubtitle = (lead: AiSessionSpan, group: ReadonlyArray<AiSessionSpan>): string => {
	const head = ((): ReadonlyArray<string> => {
		if (spanFailed(lead)) {
			const errorType = lead.genAi.errorType
			if (errorType !== undefined && errorType !== "") return [errorType]
			return [lead.statusMessage === "" ? "error" : lead.statusMessage]
		}
		if (isLlmCall(lead)) {
			const tokens = spanTokenBuckets(lead)
			if (tokens !== undefined && tokens.total > 0) {
				const completion = Num.sum(tokens.output, tokens.reasoning)
				return [
					`${formatNumber(Num.subtract(tokens.total, completion))} → ${formatNumber(completion)}`,
				]
			}
			const model = spanModel(lead)
			return model === undefined ? [] : [shortTarget(model)]
		}
		return lead.genAi.agentName === undefined ? [] : [lead.genAi.agentName]
	})()
	const failed = Arr.filter(group, (member) => spanFailed(member)).length
	return Arr.join(
		[
			...head,
			formatDuration(
				Num.subtract(
					Num.ReducerMax.combineAll(Arr.map(group, spanEndMs)),
					Num.ReducerMin.combineAll(Arr.map(group, spanStartMs)),
				),
			),
			...(group.length > 1 && failed > 0 ? [`${failed} failed`] : []),
		],
		" · ",
	)
}

type LaneOptions = Readonly<{ mergeRepeats: boolean; query: string; agentSpansOnly: boolean }>

const layoutLane = (turn: SessionTurn, laneTop: number, options: LaneOptions): FlowLane | undefined => {
	const spans = flowSpans(turn, options.query, options.agentSpansOnly)
	if (spans.length === 0) return undefined
	const groups = options.mergeRepeats ? mergeConsecutive(spans) : spans
	const columns = assignColumns(groups)
	const rowHeights = Arr.reduce<(typeof columns)[number], ReadonlyArray<number>>(
		columns,
		[],
		(heights, column, index) => {
			const row = Math.floor(Num.divideUnsafe(index, MAX_COLUMNS))
			const height = Num.subtract(
				Num.multiply(column.length, Num.sum(NODE_HEIGHT, STACK_GAP)),
				STACK_GAP,
			)
			const next = [...heights]
			next[row] = Num.ReducerMax.combine(heights[row] ?? 0, height)
			return next
		},
	)
	const rowTops = Arr.map(rowHeights, (_, row) =>
		Num.sum(
			laneTop,
			Arr.reduce(rowHeights.slice(0, row), 0, (top, height) => Num.sum(Num.sum(top, height), WRAP_GAP)),
		),
	)
	const placed = new Map<string, { node: FlowNode; column: number }>()
	const nodes = Arr.flatMap(columns, (column, columnIndex) =>
		Arr.flatMap(column, (group, stackIndex) => {
			const lead = Option.getOrElse(
				Arr.findFirst(group.spans, (member) => spanFailed(member)),
				() => group.spans[0],
			)
			if (lead === undefined) return []
			const node: FlowNode = {
				key: lead.spanId,
				span: lead,
				category: classifyAiSpan(lead),
				title: nodeTitle(lead),
				subtitle: nodeSubtitle(lead, group.spans),
				isErrored: spanFailed(lead),
				count: group.spans.length,
				x: Num.sum(
					Num.sum(LANE_LABEL_WIDTH, CANVAS_PADDING),
					Num.multiply(Num.remainder(columnIndex, MAX_COLUMNS), Num.sum(NODE_WIDTH, COLUMN_GAP)),
				),
				y: Num.sum(
					rowTops[Math.floor(Num.divideUnsafe(columnIndex, MAX_COLUMNS))] ?? laneTop,
					Num.multiply(stackIndex, Num.sum(NODE_HEIGHT, STACK_GAP)),
				),
			}
			Arr.forEach(group.spans, (member) => placed.set(member.spanId, { node, column: columnIndex }))
			return [node]
		}),
	)
	const edges = Arr.flatMap(groups, (group): ReadonlyArray<readonly [FlowNode, FlowNode]> => {
		const first = group.spans[0]
		if (group.parentSpanId === undefined || first === undefined) return []
		const from = placed.get(group.parentSpanId)
		const to = placed.get(first.spanId)
		if (from === undefined || to === undefined || to.column <= from.column) return []
		if (
			Math.floor(Num.divideUnsafe(from.column, MAX_COLUMNS)) !==
			Math.floor(Num.divideUnsafe(to.column, MAX_COLUMNS))
		)
			return []
		return [[from.node, to.node]]
	})
	const height = Num.sum(
		Arr.reduce(rowHeights, 0, (total, rowHeight) => Num.sum(total, rowHeight)),
		Num.multiply(Num.decrement(rowHeights.length), WRAP_GAP),
	)
	return { turn, nodes, edges, height }
}

/** One lane per turn with anything to draw, stacked top to bottom. */
export const layoutLanes = (
	turns: ReadonlyArray<SessionTurn>,
	options: LaneOptions,
): ReadonlyArray<FlowLane> =>
	Arr.reduce<SessionTurn, Readonly<{ lanes: ReadonlyArray<FlowLane>; top: number }>>(
		turns,
		{ lanes: [], top: CANVAS_PADDING },
		(state, turn) => {
			const lane = layoutLane(turn, state.top, options)
			return lane === undefined
				? state
				: { lanes: [...state.lanes, lane], top: Num.sum(Num.sum(state.top, lane.height), LANE_GAP) }
		},
	).lanes

/** Panning stays within a margin of the graph. */
export const translateExtentOf = (
	lanes: ReadonlyArray<FlowLane>,
): readonly [readonly [number, number], readonly [number, number]] => {
	const nodes = Arr.flatMap(lanes, (lane) => lane.nodes)
	const maxX = Num.ReducerMax.combineAll([0, ...Arr.map(nodes, (node) => Num.sum(node.x, NODE_WIDTH))])
	const maxY = Num.ReducerMax.combineAll([0, ...Arr.map(nodes, (node) => Num.sum(node.y, NODE_HEIGHT))])
	return [
		[-PAN_MARGIN, -PAN_MARGIN],
		[Num.sum(maxX, PAN_MARGIN), Num.sum(maxY, PAN_MARGIN)],
	]
}
