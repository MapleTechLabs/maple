import { ceil, floor } from "@maple/math"
import { clampViewport, viewportBounds } from "../clamp-viewport"
import { isStatusCodePreset, resolveColorValue, type ColorByField } from "../color-by"
import {
	DEFAULT_MAX_WINDOW_MS,
	MIN_TICK_PX,
	OVERSCAN,
	ROW_GAP,
	ROW_HEIGHT,
	type ViewportState,
} from "../trace-timeline-types"
import { getValueHue } from "@maple/ui/lib/colors"
import { spanStartMs } from "@maple/ui/lib/span-tree"
import type { SpanNodeData } from "@maple/views/traces/trace-data"
import { Number as Num, DateTime, Array as Arr, String as Str, Option } from "effect"

// The timeline layout over the Model's readonly tree.

export const ROW_PITCH = Num.sum(ROW_HEIGHT, ROW_GAP)

// The border carries the hue; the fill is that colour washed into the page background, so bars
// read in both themes. Oklab, not oklch: the backgrounds carry a hue that would rotate the mix.
const NEUTRAL_BORDER = "var(--muted-foreground)"
const ERROR_BORDER = "var(--severity-error)"
const wash = (color: string, percent: number): string =>
	`color-mix(in oklab, ${color} ${percent}%, var(--background))`

const barBorderFromHue = (hue: number | null, isError: boolean, statusPreset: boolean): string => {
	if (isError && !statusPreset) return ERROR_BORDER
	if (hue === null) return NEUTRAL_BORDER
	return `oklch(0.55 0.18 ${hue})`
}

const barFillFromHue = (hue: number | null, isError: boolean, statusPreset: boolean): string => {
	if (isError && !statusPreset) return wash(ERROR_BORDER, 22)
	return wash(barBorderFromHue(hue, false, statusPreset), hue === null ? 12 : 16)
}

/** A timeline bar over `SpanNodeData`. */
export interface Bar {
	readonly span: SpanNodeData
	readonly startMs: number
	readonly endMs: number
	readonly offsetStartMs: number
	readonly offsetEndMs: number
	readonly depth: number
	readonly isError: boolean
	readonly isCollapsed: boolean
	readonly childCount: number
	readonly fill: string
	readonly borderColor: string
	readonly hasChildren: boolean
}

export const countDescendants = (node: SpanNodeData): number =>
	Arr.reduce(node.children, 0, (sum, child) => Num.sum(Num.increment(sum), countDescendants(child)))

/** `layoutSpans`: the visible rows, depth-first, collapsed subtrees skipped. */
export const layoutSpans = (
	rootSpans: ReadonlyArray<SpanNodeData>,
	expanded: ReadonlySet<string>,
	colorBy: ColorByField,
	traceStartMs: number,
): ReadonlyArray<Bar> => {
	const statusPreset = isStatusCodePreset(colorBy)
	const bars: Array<Bar> = []
	const visit = (node: SpanNodeData): void => {
		const startMs = spanStartMs(node)
		const endMs = Num.sum(startMs, node.durationMs)
		const hasChildren = node.children.length > 0
		const isCollapsed = hasChildren && !expanded.has(node.spanId)
		const isError = node.statusCode === "Error"
		const hue = getValueHue(resolveColorValue(node, colorBy))
		const bar: Bar = {
			span: node,
			startMs,
			endMs,
			offsetStartMs: Num.subtract(startMs, traceStartMs),
			offsetEndMs: Num.subtract(endMs, traceStartMs),
			depth: node.depth,
			isError,
			isCollapsed,
			childCount: isCollapsed ? countDescendants(node) : 0,
			fill: barFillFromHue(hue, isError, statusPreset),
			borderColor: barBorderFromHue(hue, isError, statusPreset),
			hasChildren,
		}
		bars.push(bar)
		if (!isCollapsed) Arr.forEach(node.children, visit)
	}
	Arr.forEach(rootSpans, visit)
	return bars
}

/** Every span id with children, bucketed by depth (`collectParentIdsByLevel`). */
export const collectParentIdsByLevel = (rootSpans: ReadonlyArray<SpanNodeData>): Map<number, Set<string>> => {
	const byLevel = new Map<number, Set<string>>()
	const visit = (node: SpanNodeData): void => {
		if (node.children.length === 0) return
		const level = byLevel.get(node.depth) ?? new Set<string>()
		level.add(node.spanId)
		byLevel.set(node.depth, level)
		Arr.forEach(node.children, visit)
	}
	Arr.forEach(rootSpans, visit)
	return byLevel
}

const allSpans = (rootSpans: ReadonlyArray<SpanNodeData>): ReadonlyArray<SpanNodeData> =>
	Arr.flatMap(rootSpans, (node) => [node, ...allSpans(node.children)])

export const countSpans = (rootSpans: ReadonlyArray<SpanNodeData>): number => allSpans(rootSpans).length

/** The trace bounds over every span, reported window as the fallback; never zero-width. */
export const traceBounds = (
	rootSpans: ReadonlyArray<SpanNodeData>,
	traceStartTime: string,
	totalDurationMs: number,
): { traceStartMs: number; traceEndMs: number } => {
	const reportedStart =
		Option.getOrUndefined(DateTime.make(traceStartTime))?.epochMilliseconds ?? Number.NaN
	const finite = Arr.filter(
		Arr.map(allSpans(rootSpans), (node) => ({ start: spanStartMs(node), duration: node.durationMs })),
		({ start }) => Number.isFinite(start),
	)
	const start =
		finite.length === 0
			? reportedStart
			: Num.ReducerMin.combineAll([reportedStart, ...Arr.map(finite, (s) => s.start)])
	const end =
		finite.length === 0
			? Num.sum(reportedStart, totalDurationMs)
			: Num.ReducerMax.combineAll([
					Num.sum(reportedStart, totalDurationMs),
					...Arr.map(finite, (s) => Num.sum(s.start, s.duration)),
				])
	return { traceStartMs: start, traceEndMs: end <= start ? Num.increment(start) : end }
}

/** `defaultViewport`: the padded trace, or its first 10 s for long traces. */
export const defaultViewport = (traceStartMs: number, traceEndMs: number): ViewportState => {
	const bounds = viewportBounds(traceStartMs, traceEndMs)
	if (Num.subtract(traceEndMs, traceStartMs) <= DEFAULT_MAX_WINDOW_MS)
		return clampViewport({ startMs: bounds.loMs, endMs: bounds.hiMs }, traceStartMs, traceEndMs)
	const pad = Num.multiply(DEFAULT_MAX_WINDOW_MS, 0.02)
	return clampViewport(
		{
			startMs: Num.subtract(traceStartMs, pad),
			endMs: Num.sum(Num.sum(traceStartMs, DEFAULT_MAX_WINDOW_MS), pad),
		},
		traceStartMs,
		traceEndMs,
	)
}

const NICE_INTERVALS = [
	0.001, 0.002, 0.005, 0.01, 0.02, 0.05, 0.1, 0.2, 0.5, 1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 2000,
	5000, 10000, 20000, 60000,
]

const niceIntervalAtLeast = (raw: number): number =>
	Option.getOrElse(
		Arr.findFirst(NICE_INTERVALS, (nice) => nice >= raw),
		() => Num.ReducerMax.combine(60_000, Num.multiply(ceil(Num.divideUnsafe(raw, 60_000)), 60_000)),
	)

/** `computeTimeAxisTicks`: offsets from the trace start, budgeted against the column width. */
export const computeTimeAxisTicks = (
	viewport: ViewportState,
	traceStartMs: number,
	columnWidthPx: number,
): { ticks: ReadonlyArray<number>; intervalMs: number } => {
	const visible = Num.subtract(viewport.endMs, viewport.startMs)
	if (!(visible > 0) || !(columnWidthPx > 0)) return { ticks: [], intervalMs: 1 }
	const maxTicks = Num.ReducerMax.combine(1, floor(Num.divideUnsafe(columnWidthPx, MIN_TICK_PX)))
	const intervalMs = niceIntervalAtLeast(Num.divideUnsafe(visible, maxTicks))
	const from = Num.subtract(viewport.startMs, traceStartMs)
	const to = Num.subtract(viewport.endMs, traceStartMs)
	const first = Num.multiply(ceil(Num.divideUnsafe(from, intervalMs)), intervalMs)
	// Accumulates (`t += intervalMs`) rather than multiplying, so float drift stays stable.
	const ticks = Arr.reduce<unknown, { list: Array<number>; t: number; done: boolean }>(
		Array.from({ length: 512 }),
		{ list: [], t: first, done: false },
		(acc) => {
			if (acc.done || acc.t > to) return { ...acc, done: true }
			acc.list.push(acc.t)
			return { ...acc, t: Num.sum(acc.t, intervalMs) }
		},
	).list
	return { ticks, intervalMs }
}

const NO_MATCHES: ReadonlySet<string> = new Set()
const lastMatches: Array<{ bars: ReadonlyArray<Bar>; query: string; matches: ReadonlySet<string> }> = []

/** The span ids matching `query`, reused while the bars and query are the same. */
export const computeSearchMatches = (bars: ReadonlyArray<Bar>, query: string): ReadonlySet<string> => {
	if (Str.trim(query) === "") return NO_MATCHES
	const last = lastMatches[0]
	if (last !== undefined && last.bars === bars && last.query === query) return last.matches
	const matches = searchMatches(bars, query)
	lastMatches[0] = { bars, query, matches }
	return matches
}

const searchMatches = (bars: ReadonlyArray<Bar>, query: string): ReadonlySet<string> => {
	const q = Str.toLowerCase(query)
	return new Set(
		Arr.map(
			Arr.filter(
				bars,
				(bar) =>
					Str.includes(q)(Str.toLowerCase(bar.span.spanName)) ||
					Str.includes(q)(Str.toLowerCase(bar.span.serviceName)) ||
					Str.includes(q)(Str.toLowerCase(bar.span.spanId)),
			),
			(bar) => bar.span.spanId,
		),
	)
}

/** `Virtualizer.getVirtualItems()` for fixed `ROW_PITCH` rows (virtual-core's range + overscan). */
export const virtualRange = (count: number, scrollTop: number, height: number): ReadonlyArray<number> => {
	if (count === 0 || height === 0) return []
	const last = Num.decrement(count)
	const startIndex =
		count <= 1
			? 0
			: Num.ReducerMin.combine(
					last,
					Num.ReducerMax.combine(0, floor(Num.divideUnsafe(scrollTop, ROW_PITCH))),
				)
	const limit = Num.sum(scrollTop, height)
	const endIndex =
		count <= 1
			? last
			: Num.ReducerMin.combine(
					last,
					Num.ReducerMax.combine(
						startIndex,
						Num.decrement(ceil(Num.divideUnsafe(limit, ROW_PITCH))),
					),
				)
	const from = Num.ReducerMax.combine(Num.subtract(startIndex, OVERSCAN), 0)
	const to = Num.ReducerMin.combine(Num.sum(endIndex, OVERSCAN), last)
	return Array.from({ length: Num.increment(Num.subtract(to, from)) }, (_, i) => Num.sum(from, i))
}

export interface MinimapSpan {
	readonly spanId: string
	readonly depth: number
	readonly leftPercent: number
	readonly widthPercent: number
	readonly bgColor: string
	readonly isError: boolean
}

const NEUTRAL_MINIMAP_BG = "oklch(0.50 0.02 0)"
const ERROR_MINIMAP_BG = "oklch(0.62 0.22 25)"

export const collectMinimapSpans = (
	rootSpans: ReadonlyArray<SpanNodeData>,
	domainStartMs: number,
	domainDurationMs: number,
	colorBy: ColorByField,
): { spans: ReadonlyArray<MinimapSpan>; maxDepth: number } => {
	const statusPreset = isStatusCodePreset(colorBy)
	const nodes = allSpans(rootSpans)
	const spans = Arr.map(nodes, (node): MinimapSpan => {
		const leftPercent = Num.multiply(
			Num.divideUnsafe(Num.subtract(spanStartMs(node), domainStartMs), domainDurationMs),
			100,
		)
		const widthPercent = Num.multiply(Num.divideUnsafe(node.durationMs, domainDurationMs), 100)
		const isError = node.statusCode === "Error"
		const hue = getValueHue(resolveColorValue(node, colorBy))
		const bgColor =
			isError && !statusPreset
				? ERROR_MINIMAP_BG
				: hue === null
					? NEUTRAL_MINIMAP_BG
					: `oklch(0.50 0.14 ${hue})`
		const clampedLeft = Num.ReducerMax.combine(0, leftPercent)
		return {
			spanId: node.spanId,
			depth: node.depth,
			leftPercent: clampedLeft,
			widthPercent: Num.ReducerMin.combine(widthPercent, Num.subtract(100, clampedLeft)),
			bgColor,
			isError,
		}
	})
	// Errors last, painted on top of same-position siblings (a stable sort).
	return {
		spans: [...spans].sort((a, b) => Num.subtract(Number(a.isError), Number(b.isError))),
		maxDepth: Arr.reduce(nodes, 0, (max, node) => Num.ReducerMax.combine(max, node.depth)),
	}
}
