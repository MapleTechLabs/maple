import { spanStartMs } from "@maple/ui/lib/span-tree"
import type { SpanNode } from "@maple/ui/lib/types"
import { DateTime, Number as Num, Array as Arr, Option } from "effect"

// The bar geometry of the flamegraph and its minimap.

export interface FlamegraphInput {
	readonly rootSpans: ReadonlyArray<SpanNode>
	readonly totalDurationMs: number
	readonly traceStartTime: string
	readonly services: ReadonlyArray<string>
}

export interface FlamegraphBar {
	readonly span: SpanNode
	readonly depth: number
	readonly lane: number
	readonly leftPercent: number
	readonly widthPercent: number
}

const walk = (node: SpanNode, visit: (node: SpanNode) => void): void => {
	visit(node)
	Arr.forEach(node.children, (child) => walk(child, visit))
}

/** Bars relative to the focused span (or the whole trace), one lane per depth before packing. */
const barsOf = (input: FlamegraphInput, focused: SpanNode | undefined): ReadonlyArray<FlamegraphBar> => {
	const refStartMs =
		focused === undefined
			? (Option.getOrUndefined(DateTime.make(input.traceStartTime))?.epochMilliseconds ?? Number.NaN)
			: spanStartMs(focused)
	const refDurationMs = focused === undefined ? input.totalDurationMs : focused.durationMs
	const bars: Array<FlamegraphBar> = []
	const visit = (node: SpanNode): void => {
		const leftPercent = Num.multiply(
			Num.divideUnsafe(Num.subtract(spanStartMs(node), refStartMs), refDurationMs),
			100,
		)
		const widthPercent = Num.multiply(Num.divideUnsafe(node.durationMs, refDurationMs), 100)
		if (Num.sum(leftPercent, widthPercent) < 0 || leftPercent > 100) return
		const depth = focused === undefined ? node.depth : Num.subtract(node.depth, focused.depth)
		const left = Num.ReducerMax.combine(0, leftPercent)
		bars.push({
			span: node,
			depth,
			lane: depth,
			leftPercent: left,
			widthPercent: Num.ReducerMin.combine(widthPercent, Num.subtract(100, left)),
		})
		Arr.forEach(node.children, visit)
	}
	if (focused === undefined) Arr.forEach(input.rootSpans, visit)
	else visit(focused)
	return bars
}

/** Packs each depth's bars into as few lanes as they fit, depth after depth. */
const packLanes = (
	bars: ReadonlyArray<FlamegraphBar>,
): { bars: ReadonlyArray<FlamegraphBar>; totalLanes: number } => {
	const depths = [...new Set(Arr.map(bars, (bar) => bar.depth))].sort((a, b) => Num.subtract(a, b))
	const packed: Array<FlamegraphBar> = []
	let laneOffset = 0
	Arr.forEach(depths, (depth) => {
		const lanes: Array<number> = []
		const group = Arr.filter(bars, (bar) => bar.depth === depth).sort((a, b) =>
			Num.subtract(a.leftPercent, b.leftPercent),
		)
		Arr.forEach(group, (bar) => {
			const index = Option.getOrElse(
				Arr.findFirstIndex(lanes, (end) => bar.leftPercent >= end),
				() => lanes.length,
			)
			lanes[index] = Num.sum(bar.leftPercent, bar.widthPercent)
			packed.push({ ...bar, lane: Num.sum(laneOffset, index) })
		})
		laneOffset = Num.sum(laneOffset, lanes.length)
	})
	return { bars: packed, totalLanes: laneOffset }
}

export interface FlamegraphLayout {
	readonly bars: ReadonlyArray<FlamegraphBar>
	readonly totalLanes: number
}

// Hovers and minimap drags re-render without changing the layout: one per trace and zoom.
const layouts = new WeakMap<FlamegraphInput, Map<string, FlamegraphLayout>>()
const minimaps = new WeakMap<FlamegraphInput, MinimapLayout>()

export const flamegraphBars = (input: FlamegraphInput, focused: SpanNode | undefined): FlamegraphLayout => {
	const byFocus = layouts.get(input) ?? new Map<string, FlamegraphLayout>()
	layouts.set(input, byFocus)
	const key = focused?.spanId ?? ""
	const cached = byFocus.get(key)
	if (cached !== undefined) return cached
	const layout = packLanes(barsOf(input, focused))
	byFocus.set(key, layout)
	return layout
}

export interface MinimapBar {
	readonly span: SpanNode
	readonly depth: number
	readonly leftPercent: number
	readonly widthPercent: number
}

export interface MinimapLayout {
	readonly bars: ReadonlyArray<MinimapBar>
	readonly maxDepth: number
}

/** Every span over the whole trace, at its tree depth. */
export const minimapBars = (input: FlamegraphInput): MinimapLayout => {
	const cached = minimaps.get(input)
	if (cached !== undefined) return cached
	const traceStartMs =
		Option.getOrUndefined(DateTime.make(input.traceStartTime))?.epochMilliseconds ?? Number.NaN
	const bars: Array<MinimapBar> = []
	Arr.forEach(input.rootSpans, (root) =>
		walk(root, (node) => {
			const leftPercent = Num.ReducerMax.combine(
				0,
				Num.multiply(
					Num.divideUnsafe(Num.subtract(spanStartMs(node), traceStartMs), input.totalDurationMs),
					100,
				),
			)
			const widthPercent = Num.multiply(Num.divideUnsafe(node.durationMs, input.totalDurationMs), 100)
			bars.push({
				span: node,
				depth: node.depth,
				leftPercent,
				widthPercent: Num.ReducerMin.combine(widthPercent, Num.subtract(100, leftPercent)),
			})
		}),
	)
	const layout = {
		bars,
		maxDepth: Arr.reduce(bars, 0, (max, bar) => Num.ReducerMax.combine(max, bar.depth)),
	}
	minimaps.set(input, layout)
	return layout
}

/** The deepest span under a point of the minimap, as a percent of the trace. */
export const spanAtMinimapPercent = (input: FlamegraphInput, percent: number): SpanNode | undefined =>
	Arr.reduce(
		Arr.filter(
			minimapBars(input).bars,
			(bar) => percent >= bar.leftPercent && percent <= Num.sum(bar.leftPercent, bar.widthPercent),
		),
		undefined,
		(deepest: MinimapBar | undefined, bar) =>
			deepest === undefined || bar.depth > deepest.depth ? bar : deepest,
	)?.span
