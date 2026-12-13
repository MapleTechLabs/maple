import { countLabel } from "@maple/ui/lib/format"
import { Number as Num, Array as Arr, Record as Rec, String as Str } from "effect"
import { colorByFromId, colorByLabel, DEFAULT_COLOR_BY, type ColorByField } from "../color-by"
import type { SpanNodeData } from "../trace-data"
import { SIDEBAR_WIDTH_NARROW_MIN, type ViewportState } from "../trace-timeline-types"
import { type Bar, layoutSpans } from "./layout"

// What the timeline derives from its state, shared by the Foldkit view and the Effect UI port:
// the laid-out bars, the keys it takes, the label column's width, tick positions and the
// color-by picker's entries.

export const colorByOf = (id: string): ColorByField => colorByFromId(id) ?? DEFAULT_COLOR_BY

/** What the bars are laid out from. */
export type BarsInput = Readonly<{
	rootSpans: ReadonlyArray<SpanNodeData>
	expandedSpanIds: ReadonlyArray<string>
	colorBy: string
	traceStartMs: number
}>

type BarsEntry = Readonly<{
	expandedSpanIds: ReadonlyArray<string>
	colorBy: string
	traceStartMs: number
	bars: ReadonlyArray<Bar>
}>

const barsCache = new WeakMap<ReadonlyArray<SpanNodeData>, BarsEntry>()

/** The visible rows of the current tree, expansion and color scheme, laid out once per change. */
export const barsOf = <A extends BarsInput>(input: A): ReadonlyArray<Bar> => {
	const cached = barsCache.get(input.rootSpans)
	if (
		cached !== undefined &&
		cached.expandedSpanIds === input.expandedSpanIds &&
		cached.colorBy === input.colorBy &&
		cached.traceStartMs === input.traceStartMs
	)
		return cached.bars
	const bars = layoutSpans(
		input.rootSpans,
		new Set(input.expandedSpanIds),
		colorByOf(input.colorBy),
		input.traceStartMs,
	)
	barsCache.set(input.rootSpans, {
		expandedSpanIds: input.expandedSpanIds,
		colorBy: input.colorBy,
		traceStartMs: input.traceStartMs,
		bars,
	})
	return bars
}

/** The keys the timeline consumes (and `preventDefault`s) while it has focus. */
export const TIMELINE_KEYS = new Set([
	"arrowdown",
	"arrowup",
	"arrowright",
	"arrowleft",
	"enter",
	" ",
	"w",
	"+",
	"=",
	"s",
	"-",
	"_",
	"a",
	"d",
	"e",
	"f",
	"/",
	"?",
	"escape",
])

/** Never more than half a narrow pane. */
export const effectiveSidebarWidth = (
	state: Readonly<{ scrollerWidth: number; sidebarWidth: number }>,
): number =>
	state.scrollerWidth > 0
		? Num.ReducerMax.combine(
				SIDEBAR_WIDTH_NARROW_MIN,
				Num.ReducerMin.combine(
					state.sidebarWidth,
					Num.round(Num.multiply(state.scrollerWidth, 0.5), 0),
				),
			)
		: state.sidebarWidth

/** One tick of the ruler or the grid behind the rows, at its viewport percentage. */
export const tickLeft = (
	offset: number,
	state: Readonly<{ viewport: ViewportState; traceStartMs: number }>,
): string => {
	const visible = Num.subtract(state.viewport.endMs, state.viewport.startMs)
	const vp0 = Num.subtract(state.viewport.startMs, state.traceStartMs)
	return `${Num.multiply(Num.divideUnsafe(Num.subtract(offset, vp0), visible), 100)}%`
}

type AttributeKey = Readonly<{ kind: "spanAttribute" | "resourceAttribute"; key: string; count: number }>

const MAX_KEYS_PER_SOURCE = 20

const countKeys = (
	spans: ReadonlyArray<SpanNodeData>,
	read: (span: SpanNodeData) => Readonly<Record<string, string>>,
) => {
	const counts = new Map<string, number>()
	// The trace query projects fixed keys as "" when a span lacks them; only real values count.
	const visit = (span: SpanNodeData): void => {
		Arr.forEach(Rec.toEntries(read(span)), ([key, value]) => {
			if (value !== "") counts.set(key, Num.increment(counts.get(key) ?? 0))
		})
		Arr.forEach(span.children, visit)
	}
	Arr.forEach(spans, visit)
	return [...counts.entries()]
		.sort((a, b) => (b[1] !== a[1] ? Num.subtract(b[1], a[1]) : Str.localeCompare(b[0])(a[0])))
		.slice(0, MAX_KEYS_PER_SOURCE)
}

/** The trace's commonest span and resource attribute keys, 20 of each. */
export const attributeKeys = (rootSpans: ReadonlyArray<SpanNodeData>): ReadonlyArray<AttributeKey> => [
	...Arr.map(
		countKeys(rootSpans, (span) => span.spanAttributes),
		([key, count]) => ({ kind: "spanAttribute" as const, key, count }),
	),
	...Arr.map(
		countKeys(rootSpans, (span) => span.resourceAttributes),
		([key, count]) => ({ kind: "resourceAttribute" as const, key, count }),
	),
]

/** A color-by option, shaped as both Selects' entries. */
type ColorByOption = Readonly<{ value: string; label: string; title?: string }>

export type ColorByEntry =
	| Readonly<{ _tag: "Separator" }>
	| Readonly<{ _tag: "Group"; label: string; isSelectLabel: true; items: ReadonlyArray<ColorByOption> }>

const PRESETS = ["preset:service", "preset:spanKind", "preset:statusCode"] as const

const buildColorByEntries = (rootSpans: ReadonlyArray<SpanNodeData>): ReadonlyArray<ColorByEntry> => {
	const keys = attributeKeys(rootSpans)
	const group = (label: string, kind: AttributeKey["kind"]): ReadonlyArray<ColorByEntry> => {
		const items = Arr.filter(keys, (key) => key.kind === kind)
		return items.length === 0
			? []
			: [
					{ _tag: "Separator" },
					{
						_tag: "Group",
						label,
						isSelectLabel: true,
						items: Arr.map(items, (key) => ({
							value: `${kind === "spanAttribute" ? "span" : "resource"}:${key.key}`,
							label: key.key,
							title: countLabel(key.count, "span"),
						})),
					},
				]
	}
	return [
		{
			_tag: "Group",
			label: "Presets",
			isSelectLabel: true,
			items: Arr.map(PRESETS, (id) => ({ value: id, label: colorByLabel(colorByOf(id)) })),
		},
		...group("Span attributes", "spanAttribute"),
		...group("Resource attributes", "resourceAttribute"),
	]
}

const colorByEntriesCache = new WeakMap<ReadonlyArray<SpanNodeData>, ReadonlyArray<ColorByEntry>>()

/** The picker's entries, built once per trace: walking every span's attributes on each render is costly. */
export const colorByEntries = (rootSpans: ReadonlyArray<SpanNodeData>): ReadonlyArray<ColorByEntry> => {
	const cached = colorByEntriesCache.get(rootSpans)
	if (cached !== undefined) return cached
	const entries = buildColorByEntries(rootSpans)
	colorByEntriesCache.set(rootSpans, entries)
	return entries
}

/** The picker trigger's label for a color-by value. */
export const colorBySelectLabel = (value: string): string => colorByLabel(colorByOf(value))
