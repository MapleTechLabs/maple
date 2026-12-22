import { Command, Mount, Subscription, UiSchema, type View } from "effect/ui"
import { Html } from "effect/ui/html"
import { summarizeClockSkew } from "@maple/ui/lib/span-tree"
import { Number as Num, Array as Arr, Option, Schema, Stream, String as Str } from "effect"
import {
	collectAllCollapsibleIds,
	collectAncestorIds,
	collectDescendantParentIds,
	computeCollapseOneLevel,
	computeDefaultExpandedSpanIds,
	computeExpandOneLevel,
} from "../../traces/auto-collapse"
import { clampViewport, viewportBounds } from "../../traces/clamp-viewport"
import { colorByFieldId, colorByFromId } from "../../traces/color-by"
import {
	barsOf,
	colorByEntries,
	colorByOf,
	colorBySelectLabel,
	effectiveSidebarWidth,
	tickLeft,
} from "../../traces/timeline/derive"
import {
	type Bar,
	collectParentIdsByLevel,
	computeTimeAxisTicks,
	countSpans,
	defaultViewport,
	ROW_PITCH,
	traceBounds,
	virtualRange,
} from "../../traces/timeline/layout"
import { Viewport } from "../../traces/timeline/model"
import { matchAt, searchSpans, stepMatchCursor } from "../../traces/span-search"
import { SpanEvents, TraceData, toSpanNode, toSpanNodes } from "../../traces/trace-data"
import {
	SIDEBAR_WIDTH_DEFAULT,
	SIDEBAR_WIDTH_MAX,
	SIDEBAR_WIDTH_MIN,
	SIDEBAR_WIDTH_NARROW_MIN,
} from "../../traces/trace-timeline-types"
import { EmptyMessage } from "../Empty"
import { SpanSearchBar } from "./SpanSearchBar"
import { Select, SelectView } from "../Select"
import { HStack, VStack } from "../Stack"
import { styleText } from "../style-text"
import { Typography } from "../Typography"
import {
	type ClockSkewSummary,
	type TimelineChromeState,
	TimelineMinimap,
	TimelineTimeAxis,
	TimelineToolbar,
	type ToolbarIds,
} from "./TimelineChrome"
import { TimelineFooter, TimelineShortcuts } from "./TimelineFooter"
import {
	FocusTimelineSearch,
	MeasureTimelineBody,
	ReadSidebarWidth,
	ScrollTimelineToRow,
	TrackSidebarResize,
	TrackTimelineInteractions,
	TrackTimelineKeys,
	WriteSidebarWidth,
} from "./TimelineMounts"
import { TimelineRow, type TimelineRowEvents } from "./TimelineRow"

// The Timeline tab of the trace detail page (Effect UI), as `../../traces/timeline`: rows on a
// zoomable time scale with search, keyboard navigation, a minimap and a color-by picker. The page
// owns the selection and the color scheme: the timeline asks for changes (`SelectedSpan`,
// `ChangedColorBy`) and follows `selectedSpanId` and `colorBy`, scrolling a new selection into view.

export const TimelineProps = Schema.Struct({
	trace: TraceData,
	traceStartTime: Schema.String,
	selectedSpanId: Schema.NullOr(Schema.String),
	/** A `colorByFieldId` (`preset:service`). */
	colorBy: Schema.String,
	spanEvents: Schema.NullOr(SpanEvents),
	/** Prefix for Base UI style ids (tooltip and select triggers). */
	idPrefix: Schema.String,
})
export type TimelineProps = typeof TimelineProps.Type

export const TimelineModel = Schema.Struct({
	viewport: Viewport,
	/** Expanded parents, keyboard focus, search. */
	expandedSpanIds: Schema.Array(Schema.String),
	focusedIndex: Schema.NullOr(Schema.Number),
	searchQuery: Schema.String,
	/** 1-based current search match; 0 = none active. */
	matchCursor: Schema.Number,
	/** The selection the scroll has caught up with. */
	selectedSpanId: Schema.NullOr(Schema.String),
	/** The stored label-column width. */
	sidebarWidth: Schema.Number,
	/** The body scroller's content box and scroll offset. */
	scrollerWidth: Schema.Number,
	scrollerHeight: Schema.Number,
	scrollTop: Schema.Number,
	hoveredSpanId: Schema.NullOr(Schema.String),
	isShowingShortcuts: Schema.Boolean,
})
export type TimelineModel = typeof TimelineModel.Type

export const TimelineMessage = UiSchema.TaggedEnum({
	CompletedReadSidebarWidth: { width: Schema.NullOr(Schema.Number) },
	MeasuredScroller: { width: Schema.Number, height: Schema.Number },
	ScrolledBody: { scrollTop: Schema.Number },
	ChangedSearch: { query: Schema.String },
	ClickedClearSearch: {},
	PressedSearchKey: { key: Schema.String, isShift: Schema.Boolean },
	PressedTimelineKey: {
		key: Schema.String,
		isShift: Schema.Boolean,
		isAlt: Schema.Boolean,
		cursorTimeMs: Schema.NullOr(Schema.Number),
	},
	ChangedViewport: { startMs: Schema.Number, endMs: Schema.Number },
	ZoomedAt: { anchorMs: Schema.Number, factor: Schema.Number },
	PannedByMs: { deltaMs: Schema.Number },
	ResizedSidebar: { delta: Schema.Number },
	EndedSidebarResize: {},
	ClickedRow: { spanId: Schema.String },
	DoubleClickedRow: { spanId: Schema.String },
	ClickedToggleCollapse: { spanId: Schema.String },
	/** ⌥-click: the whole subtree opens or closes with the span. */
	AltClickedToggleCollapse: { spanId: Schema.String },
	EnteredRow: { spanId: Schema.String },
	LeftRow: { spanId: Schema.String },
	ClickedCollapseOneLevel: {},
	ClickedExpandOneLevel: {},
	ClickedCollapseAll: {},
	ClickedExpandAll: {},
	ClickedFit: {},
	ClickedShortcuts: {},
	ClickedCloseShortcuts: {},
	/** A color-by option picked (`colorByFieldId`). */
	PickedColorBy: { colorBy: Schema.String },
	ChangedSelection: { spanId: Schema.NullOr(Schema.String) },
})
export type TimelineMessage = typeof TimelineMessage.Type

export const TimelineEvents = UiSchema.TaggedEnum({
	SelectedSpan: { spanId: Schema.String },
	ChangedColorBy: { colorBy: Schema.String },
})
export type TimelineEvents = typeof TimelineEvents.Type

const TimelineDef = Html.component({
	name: "Timeline",
	props: TimelineProps,
	model: TimelineModel,
	message: TimelineMessage,
	events: TimelineEvents,
})

/** What the timeline knows of its trace, worked out once per trace. */
type TraceFacts = Readonly<{
	services: ReadonlyArray<string>
	totalSpanCount: number
	skew: ClockSkewSummary | null
	traceStartMs: number
	traceEndMs: number
}>

const factsCache = new WeakMap<TraceData, Map<string, TraceFacts>>()

const factsOf = (props: TimelineProps): TraceFacts => {
	const byStart = factsCache.get(props.trace) ?? new Map<string, TraceFacts>()
	const cached = byStart.get(props.traceStartTime)
	if (cached !== undefined) return cached
	const { trace } = props
	const bounds = traceBounds(trace.rootSpans, props.traceStartTime, trace.totalDurationMs)
	const facts: TraceFacts = {
		services: [...new Set(Arr.map(trace.spans, (span) => span.serviceName))],
		totalSpanCount: countSpans(trace.rootSpans),
		skew: summarizeClockSkew(toSpanNodes(trace.rootSpans)),
		...bounds,
	}
	byStart.set(props.traceStartTime, facts)
	factsCache.set(props.trace, byStart)
	return facts
}

type State = Readonly<{ model: TimelineModel; props: TimelineProps }>

const barsFor = ({ model, props }: State) =>
	barsOf({
		rootSpans: props.trace.rootSpans,
		expandedSpanIds: model.expandedSpanIds,
		colorBy: props.colorBy,
		traceStartMs: factsOf(props).traceStartMs,
	})

const indexIn = (bars: ReadonlyArray<Bar>, spanId: string): number =>
	Option.getOrElse(
		Arr.findFirstIndex(bars, (bar) => bar.span.spanId === spanId),
		() => -1,
	)

const clamped = (state: State, viewport: Viewport): Viewport => {
	const { traceStartMs, traceEndMs } = factsOf(state.props)
	return clampViewport(viewport, traceStartMs, traceEndMs)
}

/** Zooms to the span with 10% padding. TODO(animation): ease it; applied at once here. */
const zoomedTo = (state: State, startMs: number, endMs: number): Viewport => {
	const padding = Num.ReducerMax.combine(Num.multiply(Num.subtract(endMs, startMs), 0.1), 0.001)
	return clamped(state, { startMs: Num.subtract(startMs, padding), endMs: Num.sum(endMs, padding) })
}

const fitted = (state: State): Viewport => {
	const { traceStartMs, traceEndMs } = factsOf(state.props)
	const { loMs, hiMs } = viewportBounds(traceStartMs, traceEndMs)
	return clamped(state, { startMs: loMs, endMs: hiMs })
}

/** Cursor-anchored zoom (falling back to the viewport centre when the pointer is away) and pan. */
const zoomedAt = (state: State, anchorMs: number | null, factor: number): Viewport => {
	const { startMs, endMs } = state.model.viewport
	const duration = Num.subtract(endMs, startMs)
	if (duration <= 0) return state.model.viewport
	const anchor = anchorMs ?? Num.divideUnsafe(Num.sum(startMs, endMs), 2)
	const nextDuration = Num.divideUnsafe(duration, factor)
	const ratio = Num.divideUnsafe(Num.subtract(anchor, startMs), duration)
	const nextStart = Num.subtract(anchor, Num.multiply(ratio, nextDuration))
	return clamped(state, { startMs: nextStart, endMs: Num.sum(nextStart, nextDuration) })
}

const pannedByMs = (state: State, deltaMs: number): Viewport => {
	const { startMs, endMs } = state.model.viewport
	return clamped(state, { startMs: Num.sum(startMs, deltaMs), endMs: Num.sum(endMs, deltaMs) })
}

const pannedBy = (state: State, fraction: number): Viewport => {
	const { startMs, endMs } = state.model.viewport
	return pannedByMs(state, Num.multiply(Num.subtract(endMs, startMs), fraction))
}

/** `expanded` plus any collapsed ancestors of `spanId`, so its row is visible. */
const revealed = (
	rootSpans: TimelineProps["trace"]["rootSpans"],
	expanded: ReadonlyArray<string>,
	spanId: string,
): ReadonlyArray<string> => {
	const open = new Set(expanded)
	const folded = Arr.filter([...collectAncestorIds(toSpanNodes(rootSpans), spanId)], (id) => !open.has(id))
	return folded.length === 0 ? expanded : [...expanded, ...folded]
}

/** Expands `spanId` and every collapsible descendant under it. */
const expandedSubtree = (state: State, spanId: string): ReadonlyArray<string> => {
	const next = new Set(state.model.expandedSpanIds)
	const bar = Arr.findFirst(barsFor(state), (candidate) => candidate.span.spanId === spanId)
	const descendants = Option.isSome(bar) ? collectDescendantParentIds(toSpanNode(bar.value.span)) : []
	Arr.forEach([spanId, ...descendants], (id) => next.add(id))
	return [...next]
}

/** `wholeSubtree` drags every descendant parent to the node's new state. */
const toggled = (state: State, spanId: string, wholeSubtree: boolean): ReadonlyArray<string> => {
	const next = new Set(state.model.expandedSpanIds)
	const isExpanding = !next.has(spanId)
	const bar = Arr.findFirst(barsFor(state), (candidate) => candidate.span.spanId === spanId)
	const descendants =
		wholeSubtree && Option.isSome(bar) ? collectDescendantParentIds(toSpanNode(bar.value.span)) : []
	Arr.forEach([spanId, ...descendants], (id) => (isExpanding ? next.add(id) : next.delete(id)))
	return [...next]
}

const oneLevelOpened = ({ model, props }: State): ReadonlyArray<string> => [
	...computeExpandOneLevel(new Set(model.expandedSpanIds), collectParentIdsByLevel(props.trace.rootSpans)),
]

const oneLevelClosed = ({ model, props }: State): ReadonlyArray<string> => [
	...computeCollapseOneLevel(
		new Set(model.expandedSpanIds),
		collectParentIdsByLevel(props.trace.rootSpans),
	),
]

/** The picker's value: `colorByFieldId`, the default when the stored one does not parse. */
const colorBySelectValue = (colorBy: string): string => colorByFieldId(colorByOf(colorBy))

const COLOR_BY_SELECT_ID = "trace-timeline-color-by"

const toolbarIds = (prefix: string): ToolbarIds => ({
	depth: [
		`${prefix}-collapse-one`,
		`${prefix}-expand-one`,
		`${prefix}-collapse-all`,
		`${prefix}-expand-all`,
	],
	fit: `${prefix}-fit`,
	skew: `${prefix}-skew`,
	colorBy: `${prefix}-color-by`,
})

const ROW_EVENTS: TimelineRowEvents<TimelineMessage> = {
	clickedRow: (spanId) => TimelineMessage.ClickedRow({ spanId }),
	doubleClickedRow: (spanId) => TimelineMessage.DoubleClickedRow({ spanId }),
	enteredRow: (spanId) => TimelineMessage.EnteredRow({ spanId }),
	leftRow: (spanId) => TimelineMessage.LeftRow({ spanId }),
	clickedToggle: (spanId, isWholeSubtree) =>
		isWholeSubtree
			? TimelineMessage.AltClickedToggleCollapse({ spanId })
			: TimelineMessage.ClickedToggleCollapse({ spanId }),
}

const rowIdOf = (idPrefix: string, spanId: string): string => `${idPrefix}-row-${spanId}`

/** The rows in view plus the focused one, which `aria-activedescendant` needs mounted. */
const mountedRows = (inView: ReadonlyArray<number>, focused: number | null): ReadonlyArray<number> => {
	const first = inView[0]
	if (focused === null || first === undefined || Arr.contains(inView, focused)) return inView
	return focused < first ? [focused, ...inView] : [...inView, focused]
}

// Primitive args so `h.lazy` reuses an unchanged row; `index` is an arg, so a reused row never moves.
const PlacedRow = (
	h: Html.H<TimelineMessage>,
	bar: Bar,
	index: number,
	rowCount: number,
	isSelected: boolean,
	isFocused: boolean,
	isHovered: boolean,
	isDimmed: boolean,
	isMatched: boolean,
	showService: boolean,
	events: SpanEvents[string] | undefined,
	leftPct: number,
	rightPct: number,
	idPrefix: string,
) =>
	TimelineRow(
		h,
		bar,
		{
			id: rowIdOf(idPrefix, bar.span.spanId),
			index,
			rowCount,
			isSelected,
			isFocused,
			isHovered,
			isDimmed,
			isMatched,
			showService,
			events,
			leftPct,
			rightPct,
			markerId: (marker) => `${idPrefix}-event-${bar.span.spanId}-${marker}`,
		},
		ROW_EVENTS,
	)

const AlignedStrip = <const C extends View.Children<TimelineMessage>>(
	h: Html.H<TimelineMessage>,
	spacerClass: string,
	rowClass: string,
	cellClass: string,
	child: C,
) =>
	h.div
		.class(rowClass)
		.children(
			h.div.attrs({ class: spacerClass, style: styleText({ width: "var(--sidebar-w)" }) }),
			h.div.class(cellClass).children(child),
		)

const Body = (
	h: Html.H<TimelineMessage>,
	model: TimelineModel,
	props: TimelineProps,
	chrome: TimelineChromeState,
	services: ReadonlyArray<string>,
	sidebarWidth: number,
	bars: ReadonlyArray<Bar>,
	matches: ReadonlySet<string>,
	ticks: ReadonlyArray<number>,
) => {
	const isSearchActive = Str.trim(model.searchQuery).length > 0
	const visible = Num.subtract(model.viewport.endMs, model.viewport.startMs)
	const vp0 = Num.subtract(model.viewport.startMs, chrome.traceStartMs)
	const k = Num.divideUnsafe(100, visible)
	const focusedBar = Option.flatMap(Option.fromNullOr(model.focusedIndex), (index) => Arr.get(bars, index))
	const inView = virtualRange(bars.length, model.scrollTop, model.scrollerHeight)
	const rows = Arr.flatMap(mountedRows(inView, model.focusedIndex), (index) => {
		const bar = bars[index]
		if (bar === undefined) return []
		const spanId = bar.span.spanId
		const isMatched = isSearchActive && matches.has(spanId)
		return [
			h.lazy(
				PlacedRow,
				bar,
				index,
				bars.length,
				props.selectedSpanId === spanId,
				model.focusedIndex === index,
				model.hoveredSpanId === spanId,
				isSearchActive && !isMatched,
				isMatched,
				services.length > 1,
				props.spanEvents?.[spanId],
				Num.multiply(Num.subtract(bar.offsetStartMs, vp0), k),
				Num.multiply(Num.subtract(bar.offsetEndMs, vp0), k),
				props.idPrefix,
			),
		]
	})
	return HStack(h, { align: "stretch", grow: true, className: "relative min-h-0" })
		.attrs({
			"data-sidebar-width": String(sidebarWidth),
			"data-timeline-body": "",
			"data-trace-start": String(chrome.traceStartMs),
			"data-vp-end": String(model.viewport.endMs),
			"data-vp-start": String(model.viewport.startMs),
		})
		.onMount(
			TrackTimelineInteractions().pipe(
				Mount.map((event) => {
					switch (event._tag) {
						case "ZoomedToRange":
							return TimelineMessage.ChangedViewport({
								startMs: event.startMs,
								endMs: event.endMs,
							})
						case "ZoomedAt":
							return TimelineMessage.ZoomedAt({
								anchorMs: event.anchorMs,
								factor: event.factor,
							})
						case "PannedByMs":
							return TimelineMessage.PannedByMs({ deltaMs: event.deltaMs })
					}
				}),
			),
		)
		.children(
			h.div
				.attrs({
					"aria-activedescendant": Option.getOrUndefined(
						Option.map(focusedBar, (bar) => rowIdOf(props.idPrefix, bar.span.spanId)),
					),
					"aria-label": "Spans",
					class: "flex-1 overflow-auto select-none outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
					"data-timeline-scroller": "",
					role: "listbox",
					style: styleText({ "scrollbar-gutter": "stable" }),
					tabindex: "0",
				})
				.on("scroll", ({ top }) => TimelineMessage.ScrolledBody({ scrollTop: top }))
				.onMount(
					MeasureTimelineBody().pipe(
						Mount.map(({ width, height }) => TimelineMessage.MeasuredScroller({ width, height })),
					),
				)
				.children(
					h.div
						.attrs({
							class: "relative w-full",
							style: styleText({
								height: `${Num.multiply(bars.length, ROW_PITCH)}px`,
								"--vp0": String(vp0),
								"--vpk": String(visible > 0 ? Num.divideUnsafe(100, visible) : 0),
							}),
						})
						.children(
							h.div
								.attrs({
									"aria-hidden": "true",
									class: "pointer-events-none absolute inset-y-0 right-0 z-0",
									style: styleText({ left: "var(--sidebar-w)" }),
								})
								.children(
									Arr.map(ticks, (offset) =>
										h.span.attrs({
											class: "pointer-events-none absolute inset-y-0 w-px bg-border-subtle",
											style: styleText({ left: tickLeft(offset, chrome) }),
										}),
									),
								),
							...rows,
						),
				),
			h.div
				.attrs({
					"aria-orientation": "vertical",
					"aria-valuemax": String(SIDEBAR_WIDTH_MAX),
					"aria-valuemin": String(SIDEBAR_WIDTH_MIN),
					"aria-valuenow": String(sidebarWidth),
					class: "absolute top-0 bottom-0 z-30 w-1 -ml-0.5 cursor-col-resize bg-transparent hover:bg-primary-a3 active:bg-primary-a3 pointer-coarse:hidden",
					"data-timeline-divider": "",
					role: "separator",
					style: styleText({ left: `${sidebarWidth}px` }),
				})
				.onMount(
					TrackSidebarResize().pipe(
						Mount.map((event) =>
							event._tag === "Moved"
								? TimelineMessage.ResizedSidebar({ delta: event.delta })
								: TimelineMessage.EndedSidebarResize(),
						),
					),
				),
			h.div.attrs({
				class: "pointer-events-none absolute top-0 bottom-0 z-20 border-x border-primary/70 bg-primary-a2",
				"data-timeline-marquee": "",
				style: styleText({ display: "none" }),
			}),
			h.div
				.attrs({
					class: "pointer-events-none absolute top-0 bottom-0 left-0 z-20 w-px bg-foreground/40",
					"data-timeline-crosshair": "",
					style: styleText({ display: "none" }),
				})
				.children(
					h.span.class(
						"absolute top-1 whitespace-nowrap bg-surface-float backdrop-blur-sm px-1 font-mono text-4xs leading-3 text-muted-foreground",
					),
				),
		)
}

/** A small Select whose trigger reads "Color: Service". */
const ColorByPicker = (h: Html.H<TimelineMessage>, props: TimelineProps) => {
	const entries = colorByEntries(props.trace.rootSpans)
	return Select(h, {
		props: { id: COLOR_BY_SELECT_ID, value: colorBySelectValue(props.colorBy), entries },
		onEmit: { ChangedValue: ({ value }) => TimelineMessage.PickedColorBy({ colorBy: value }) },
		view: (select) =>
			h.span.class("contents").children(
				SelectView(h, select, {
					entries,
					size: "sm",
					ariaLabel: "Color by",
					className: "h-5 min-w-0 text-3xs gap-1 px-2 py-0 rounded-md",
					leading: [Typography(h, { tone: "muted" }).children("Color:")],
					renderValue: (value) => [colorBySelectLabel(value)],
					renderItem: (option) =>
						Str.startsWith("span:")(option.value)
							? [Typography(h, { mono: true }).children(option.label)]
							: Str.startsWith("resource:")(option.value)
								? [
										h.span.class("text-muted-foreground mr-1").children("R:"),
										Typography(h, { mono: true }).children(option.label),
									]
								: [option.label],
				}),
			),
	})
}

/** Escape: close the shortcuts, else clear the search, else drop the keyboard focus. */
const escapeFields = (model: TimelineModel): Partial<TimelineModel> =>
	model.isShowingShortcuts
		? { isShowingShortcuts: false }
		: model.searchQuery !== ""
			? { searchQuery: "", matchCursor: 0 }
			: { focusedIndex: null }

const focusOn = (index: number | null) => (index === null ? [] : [ScrollTimelineToRow.make({ index })])

/** The timeline: `Timeline(h, { props, onEmit: { SelectedSpan, ChangedColorBy } })`. */
export const Timeline = TimelineDef.make({
	init: ($) => {
		const { props } = $
		const facts = factsOf(props)
		const expanded = computeDefaultExpandedSpanIds(
			toSpanNodes(props.trace.rootSpans),
			props.selectedSpanId === null ? {} : { keepVisibleSpanId: props.selectedSpanId },
		)
		const model: TimelineModel = {
			viewport: defaultViewport(facts.traceStartMs, facts.traceEndMs),
			expandedSpanIds: [...expanded],
			focusedIndex: null,
			searchQuery: "",
			matchCursor: 0,
			selectedSpanId: props.selectedSpanId,
			sidebarWidth: SIDEBAR_WIDTH_DEFAULT,
			scrollerWidth: 0,
			scrollerHeight: 0,
			scrollTop: 0,
			hoveredSpanId: null,
			isShowingShortcuts: false,
		}
		const selectedIndex =
			props.selectedSpanId === null ? -1 : indexIn(barsFor({ model, props }), props.selectedSpanId)
		return $.set(model)
			.run(
				ReadSidebarWidth.make().pipe(
					Command.map((width) => TimelineMessage.CompletedReadSidebarWidth({ width })),
				),
			)
			.run(...focusOn(selectedIndex >= 0 ? selectedIndex : null))
	},
	update: {
		CompletedReadSidebarWidth: ($, { width }) =>
			$.evolve({
				sidebarWidth:
					width === null
						? SIDEBAR_WIDTH_DEFAULT
						: Num.ReducerMax.combine(
								SIDEBAR_WIDTH_MIN,
								Num.ReducerMin.combine(SIDEBAR_WIDTH_MAX, width),
							),
			}),
		MeasuredScroller: ($, { width, height }) =>
			$.evolve({ scrollerWidth: width, scrollerHeight: height }),
		ScrolledBody: ($, { scrollTop }) =>
			scrollTop === $.model.scrollTop ? $.model : $.evolve({ scrollTop }),
		// A new query resets the match cursor (`setMatchCursor(0)` on `searchQuery`).
		ChangedSearch: ($, { query }) => $.evolve({ searchQuery: query, matchCursor: 0 }),
		ClickedClearSearch: ($) => $.evolve({ searchQuery: "", matchCursor: 0 }),
		PressedSearchKey: ($, { key, isShift }) => {
			if (key === "Escape") return $.evolve(escapeFields($.model))
			if (key !== "Enter") return $.model
			// Enter / Shift+Enter: cycle the trace's matches, opening the parents of a folded one.
			const { rootSpans } = $.props.trace
			const matches = searchSpans(rootSpans, $.model.searchQuery)
			const next = stepMatchCursor($.model.matchCursor, matches.ids.length, isShift)
			const match = matchAt(matches, next)
			if (Option.isNone(match)) return $.model
			const spanId = match.value
			const expandedSpanIds = revealed(rootSpans, $.model.expandedSpanIds, spanId)
			const found = indexIn(barsFor({ model: { ...$.model, expandedSpanIds }, props: $.props }), spanId)
			const index = found >= 0 ? found : null
			return $.evolve({ matchCursor: next, focusedIndex: index, expandedSpanIds }).run(
				...focusOn(index),
			)
		},
		PressedTimelineKey: ($, { key, isShift, isAlt, cursorTimeMs }) => {
			const bars = barsFor($)
			const focused = $.model.focusedIndex === null ? undefined : bars[$.model.focusedIndex]
			const focus = (index: number) => $.evolve({ focusedIndex: index }).run(...focusOn(index))
			switch (Str.toLowerCase(key)) {
				case "arrowdown":
					return focus(
						$.model.focusedIndex === null
							? 0
							: Num.ReducerMin.combine(
									Num.increment($.model.focusedIndex),
									Num.decrement(bars.length),
								),
					)
				case "arrowup":
					return focus(
						$.model.focusedIndex === null
							? 0
							: Num.ReducerMax.combine(0, Num.decrement($.model.focusedIndex)),
					)
				case "arrowright":
					return focused?.hasChildren === true
						? focused.isCollapsed
							? $.evolve({ expandedSpanIds: toggled($, focused.span.spanId, isAlt) })
							: isAlt
								? $.evolve({ expandedSpanIds: expandedSubtree($, focused.span.spanId) })
								: $.model
						: $.model
				case "arrowleft":
					return focused?.hasChildren === true && !focused.isCollapsed
						? $.evolve({ expandedSpanIds: toggled($, focused.span.spanId, isAlt) })
						: $.model
				case "enter":
				case " ":
					return focused === undefined
						? $.model
						: $.emit(TimelineEvents.SelectedSpan({ spanId: focused.span.spanId }))
				case "w":
				case "+":
				case "=":
					return $.evolve({ viewport: zoomedAt($, cursorTimeMs, isShift ? 2 : 1.4) })
				case "s":
				case "-":
				case "_":
					return $.evolve({
						viewport: zoomedAt($, cursorTimeMs, isShift ? 0.5 : Num.divideUnsafe(1, 1.4)),
					})
				case "a":
					return $.evolve({ viewport: pannedBy($, isShift ? -0.4 : -0.15) })
				case "d":
					return $.evolve({ viewport: pannedBy($, isShift ? 0.4 : 0.15) })
				case "e":
					return $.evolve({ expandedSpanIds: isShift ? oneLevelClosed($) : oneLevelOpened($) })
				case "f": {
					const target =
						focused ??
						($.props.selectedSpanId === null
							? undefined
							: Option.getOrUndefined(
									Arr.findFirst(bars, (bar) => bar.span.spanId === $.props.selectedSpanId),
								))
					return $.evolve({
						viewport:
							target === undefined ? fitted($) : zoomedTo($, target.startMs, target.endMs),
					})
				}
				case "/":
					return $.run(FocusTimelineSearch.make())
				case "?":
					return $.evolve({ isShowingShortcuts: (isShowing) => !isShowing })
				case "escape":
					return $.evolve(escapeFields($.model))
				default:
					return $.model
			}
		},
		ChangedViewport: ($, { startMs, endMs }) => $.evolve({ viewport: clamped($, { startMs, endMs }) }),
		ZoomedAt: ($, { anchorMs, factor }) => $.evolve({ viewport: zoomedAt($, anchorMs, factor) }),
		PannedByMs: ($, { deltaMs }) => $.evolve({ viewport: pannedByMs($, deltaMs) }),
		ResizedSidebar: ($, { delta }) => {
			const maxWidth =
				$.model.scrollerWidth > 0
					? Num.ReducerMin.combine(
							SIDEBAR_WIDTH_MAX,
							Num.ReducerMax.combine(
								SIDEBAR_WIDTH_NARROW_MIN,
								Num.round(Num.multiply($.model.scrollerWidth, 0.5), 0),
							),
						)
					: SIDEBAR_WIDTH_MAX
			const minWidth = Num.ReducerMin.combine(SIDEBAR_WIDTH_MIN, maxWidth)
			const next = Num.clamp(Num.round(Num.sum(effectiveSidebarWidth($.model), delta), 0), {
				minimum: minWidth,
				maximum: maxWidth,
			})
			return next === $.model.sidebarWidth ? $.model : $.evolve({ sidebarWidth: next })
		},
		EndedSidebarResize: ($) => $.run(WriteSidebarWidth.make({ width: $.model.sidebarWidth })),
		ClickedRow: ($, { spanId }) => $.emit(TimelineEvents.SelectedSpan({ spanId })),
		DoubleClickedRow: ($, { spanId }) =>
			Option.match(
				Arr.findFirst(barsFor($), (bar) => bar.span.spanId === spanId),
				{
					onNone: () => $.model,
					onSome: (bar) => $.evolve({ viewport: zoomedTo($, bar.startMs, bar.endMs) }),
				},
			),
		ClickedToggleCollapse: ($, { spanId }) => $.evolve({ expandedSpanIds: toggled($, spanId, false) }),
		AltClickedToggleCollapse: ($, { spanId }) => $.evolve({ expandedSpanIds: toggled($, spanId, true) }),
		EnteredRow: ($, { spanId }) =>
			spanId === $.model.hoveredSpanId ? $.model : $.evolve({ hoveredSpanId: spanId }),
		LeftRow: ($, { spanId }) =>
			spanId === $.model.hoveredSpanId ? $.evolve({ hoveredSpanId: null }) : $.model,
		ClickedCollapseOneLevel: ($) => $.evolve({ expandedSpanIds: oneLevelClosed($) }),
		ClickedExpandOneLevel: ($) => $.evolve({ expandedSpanIds: oneLevelOpened($) }),
		ClickedCollapseAll: ($) => $.evolve({ expandedSpanIds: [] }),
		ClickedExpandAll: ($) =>
			$.evolve({
				expandedSpanIds: [...collectAllCollapsibleIds(toSpanNodes($.props.trace.rootSpans))],
			}),
		ClickedFit: ($) => $.evolve({ viewport: fitted($) }),
		ClickedShortcuts: ($) => $.evolve({ isShowingShortcuts: (isShowing) => !isShowing }),
		ClickedCloseShortcuts: ($) => $.evolve({ isShowingShortcuts: false }),
		PickedColorBy: ($, { colorBy }) =>
			colorBy === $.props.colorBy || colorByFromId(colorBy) === undefined
				? $.model
				: $.emit(TimelineEvents.ChangedColorBy({ colorBy })),
		// The page changed the selection: reveal collapsed ancestors and scroll the new span into view.
		ChangedSelection: ($, { spanId }) => {
			if (spanId === $.model.selectedSpanId) return $.model
			if (spanId === null) return $.evolve({ selectedSpanId: null })
			const expandedSpanIds = revealed($.props.trace.rootSpans, $.model.expandedSpanIds, spanId)
			const index = indexIn(barsFor({ model: { ...$.model, expandedSpanIds }, props: $.props }), spanId)
			return $.evolve({ selectedSpanId: spanId, expandedSpanIds }).run(
				...focusOn(index >= 0 ? index : null),
			)
		},
	},
	subscriptions: ($) => [
		Subscription.make("TimelineSelection", $.props.selectedSpanId ?? "", (spanId) =>
			Stream.make(TimelineMessage.ChangedSelection({ spanId: spanId === "" ? null : spanId })),
		),
	],
	view: (h, model) => {
		const props = h.props
		if (props.trace.rootSpans.length === 0)
			return EmptyMessage(h, { bordered: true, className: "p-8" }).children(
				"No spans found for this trace",
			)
		const facts = factsOf(props)
		const sidebarWidth = effectiveSidebarWidth(model)
		const bars = barsFor({ model, props })
		const matches = searchSpans(props.trace.rootSpans, model.searchQuery)
		const { ticks, intervalMs } = computeTimeAxisTicks(
			model.viewport,
			facts.traceStartMs,
			Num.ReducerMax.combine(0, Num.subtract(model.scrollerWidth, sidebarWidth)),
		)
		const chrome: TimelineChromeState = {
			rootSpans: props.trace.rootSpans,
			traceStartMs: facts.traceStartMs,
			traceEndMs: facts.traceEndMs,
			viewport: model.viewport,
			colorBy: props.colorBy,
			totalSpanCount: facts.totalSpanCount,
			skew: facts.skew,
		}
		return VStack(h, { className: "@container/timeline border h-full relative outline-none" })
			.attrs({
				style: styleText({ "--sidebar-w": `${sidebarWidth}px` }),
				// A click on the ruler or the bars around it keeps the keys; Tab still stops on the row list.
				tabindex: "-1",
			})
			.onMount(
				TrackTimelineKeys().pipe(
					Mount.map(({ key, isShift, isAlt, cursorTimeMs }) =>
						TimelineMessage.PressedTimelineKey({ key, isShift, isAlt, cursorTimeMs }),
					),
				),
			)
			.children(
				SpanSearchBar(
					h,
					{
						searchQuery: model.searchQuery,
						// A trace read again may hold fewer matches than the cursor counted.
						matchCursor: Num.ReducerMin.combine(model.matchCursor, matches.ids.length),
						matchCount: matches.ids.length,
						totalCount: facts.totalSpanCount,
					},
					{
						changedSearch: (query) => TimelineMessage.ChangedSearch({ query }),
						pressedSearchKey: (key, isShift) =>
							TimelineMessage.PressedSearchKey({ key, isShift }),
						clickedClearSearch: TimelineMessage.ClickedClearSearch(),
					},
				),
				TimelineToolbar(
					h,
					chrome,
					bars.length,
					toolbarIds(props.idPrefix),
					{
						clickedCollapseOneLevel: TimelineMessage.ClickedCollapseOneLevel(),
						clickedExpandOneLevel: TimelineMessage.ClickedExpandOneLevel(),
						clickedCollapseAll: TimelineMessage.ClickedCollapseAll(),
						clickedExpandAll: TimelineMessage.ClickedExpandAll(),
						clickedFit: TimelineMessage.ClickedFit(),
					},
					[ColorByPicker(h, props)],
				),
				AlignedStrip(
					h,
					"shrink-0 border-b border-r border-border bg-surface-faint",
					"flex shrink-0",
					"flex-1 min-w-0",
					[
						TimelineMinimap(h, chrome, TimelineMessage.ClickedFit(), (viewport) =>
							TimelineMessage.ChangedViewport(viewport),
						),
					],
				),
				AlignedStrip(
					h,
					"shrink-0 border-r border-border",
					"flex border-b border-border shrink-0",
					"flex-1 min-w-0 relative bg-background",
					[TimelineTimeAxis(h, chrome, ticks, intervalMs)],
				),
				Body(h, model, props, chrome, facts.services, sidebarWidth, bars, matches.set, ticks),
				TimelineFooter(h, facts.services, TimelineMessage.ClickedShortcuts()),
				model.isShowingShortcuts && TimelineShortcuts(h, TimelineMessage.ClickedCloseShortcuts()),
			)
	},
})
