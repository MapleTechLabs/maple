// @effect-diagnostics experimentalApiUsage:off
import { baselineDifference, baselineHtml } from "../../parity/baseline"
import { Array as Arr, Layer, Option, String as Str } from "effect"
import { describe, expect, it } from "vitest"
import { chain, RICH_TRACE, SMALL_TRACE, spanIdOf, spanNode, traceOf } from "../../fixtures/trace-fixture"
import { componentHtml, firstDifference } from "../../parity/render"
import { barsOf } from "../../traces/timeline/derive"
import type { Model } from "../../traces/timeline/model"
import { type SpanEvents, type TraceData, toSpanNode } from "../../traces/trace-data"
import {
	computeSearchMatches,
	computeTimeAxisTicks,
	countSpans,
	defaultViewport,
	traceBounds,
} from "../../traces/timeline/layout"
import { collectAllCollapsibleIds, computeDefaultExpandedSpanIds } from "../../traces/auto-collapse"
import { clampViewport } from "../../traces/clamp-viewport"
import { SIDEBAR_WIDTH_DEFAULT } from "../../traces/trace-timeline-types"
import { summarizeClockSkew } from "@maple/ui/lib/span-tree"
import { Timeline } from "./Timeline"
import {
	type TimelineChromeState,
	TimelineMinimap,
	TimelineSearchBar,
	TimelineTimeAxis,
} from "./TimelineChrome"
import { TimelineFooter, TimelineShortcuts } from "./TimelineFooter"
import { TimelineRow } from "./TimelineRow"

const EVENTS: SpanEvents = {
	[spanIdOf("http")]: [
		{ name: "exception", offsetMs: 4 },
		{ name: "", offsetMs: 12 },
	],
}

// Fixture states: what the timeline holds after mounting on a trace and after each interaction.

const entered = (trace: TraceData, colorBy = "preset:service"): Model => {
	const traceStartTime = trace.traceStartTime ?? ""
	const { traceStartMs, traceEndMs } = traceBounds(trace.rootSpans, traceStartTime, trace.totalDurationMs)
	const tree = Arr.map(trace.rootSpans, toSpanNode)
	return {
		rootSpans: trace.rootSpans,
		totalDurationMs: trace.totalDurationMs,
		traceStartTime,
		services: [...new Set(Arr.map(trace.spans, (span) => span.serviceName))],
		totalSpanCount: countSpans(trace.rootSpans),
		skew: summarizeClockSkew(tree),
		traceStartMs,
		traceEndMs,
		viewport: defaultViewport(traceStartMs, traceEndMs),
		expandedSpanIds: [...computeDefaultExpandedSpanIds(tree, {})],
		focusedIndex: null,
		searchQuery: "",
		matchCursor: 0,
		selectedSpanId: null,
		colorBy,
		spanEvents: EVENTS,
		sidebarWidth: SIDEBAR_WIDTH_DEFAULT,
		scrollerWidth: 0,
		scrollerHeight: 0,
		scrollTop: 0,
		hoveredSpanId: null,
		isShowingShortcuts: false,
	}
}

const measured = (model: Model): Model => ({ ...model, scrollerWidth: 900, scrollerHeight: 400 })

/** Expand all: every parent open. */
const expandedAll = (model: Model): Model => ({
	...model,
	expandedSpanIds: [...collectAllCollapsibleIds(Arr.map(model.rootSpans, toSpanNode))],
})

/** A new query resets the match cursor. */
const searched = (model: Model, query: string): Model => ({ ...model, searchQuery: query, matchCursor: 0 })

/** Enter in the search box: the first match is current and focused. */
const steppedToFirstMatch = (model: Model): Model => {
	const bars = barsOf(model)
	const matches = computeSearchMatches(bars, model.searchQuery)
	return Option.match(
		Arr.findFirstIndex(bars, (bar) => matches.has(bar.span.spanId)),
		{
			onNone: () => model,
			onSome: (index) => ({ ...model, matchCursor: 1, focusedIndex: index }),
		},
	)
}

/** Shift+W: zoom in 2x about the viewport centre. */
const zoomedIn = (model: Model): Model => {
	const { startMs, endMs } = model.viewport
	const center = (startMs + endMs) / 2
	const half = (endMs - startMs) / 4
	return {
		...model,
		viewport: clampViewport(
			{ startMs: center - half, endMs: center + half },
			model.traceStartMs,
			model.traceEndMs,
		),
	}
}

const chromeOf = (model: Model): TimelineChromeState => ({
	searchQuery: model.searchQuery,
	matchCursor: model.matchCursor,
	rootSpans: model.rootSpans,
	traceStartMs: model.traceStartMs,
	traceEndMs: model.traceEndMs,
	viewport: model.viewport,
	colorBy: model.colorBy,
	totalSpanCount: model.totalSpanCount,
	hasSkew: model.skew !== null,
})

const ROW_EVENTS = {
	clickedRow: () => "row",
	doubleClickedRow: () => "zoom",
	enteredRow: () => "enter",
	leftRow: () => "leave",
	clickedToggle: () => "toggle",
}

describe("timeline row parity", () => {
	it("every row of a rich trace, through each row state", async () => {
		const model = entered(RICH_TRACE)
		const expanded = expandedAll(model)
		const bars = [...barsOf(model), ...barsOf(expanded)]
		expect(bars.length).toBeGreaterThan(20)
		const states = [
			{
				isSelected: true,
				isFocused: false,
				isHovered: false,
				isDimmed: false,
				isMatched: false,
				showService: true,
				leftPct: 10,
				rightPct: 40,
			},
			{
				isSelected: false,
				isFocused: true,
				isHovered: true,
				isDimmed: true,
				isMatched: false,
				showService: false,
				leftPct: -20,
				rightPct: 140,
			},
			{
				isSelected: false,
				isFocused: false,
				isHovered: false,
				isDimmed: false,
				isMatched: true,
				showService: true,
				leftPct: 120,
				rightPct: 160,
			},
		] as const
		for (const [index, bar] of bars.entries()) {
			const base = states[index % states.length] ?? states[0]
			const state = {
				...base,
				top: index * 29,
				events: EVENTS[bar.span.spanId],
				markerId: (marker: number) => `t-event-${bar.span.spanId}-${marker}`,
			}
			expect(await baselineDifference((h) => TimelineRow(h, bar, state, ROW_EVENTS))).toBeNull()
		}
	})
})

describe("timeline chrome parity", () => {
	it("the search bar idle, searching, and stepping through matches", async () => {
		const model = measured(entered(SMALL_TRACE))
		const withQuery = searched(model, "span")
		const stepped = steppedToFirstMatch(withQuery)
		for (const state of [model, withQuery, stepped]) {
			const events = { changedSearch: () => "q", pressedSearchKey: () => "k", clickedClearSearch: "x" }
			expect(
				await baselineDifference((h) => TimelineSearchBar(h, chromeOf(state), 2, 4, events)),
			).toBeNull()
		}
	})

	it("the minimap and the time axis, fitted and zoomed, in each color scheme", async () => {
		const model = measured(entered(RICH_TRACE))
		const zoomed = zoomedIn(model)
		for (const state of [model, zoomed, measured(entered(RICH_TRACE, "preset:statusCode"))]) {
			expect(await baselineDifference((h) => TimelineMinimap(h, chromeOf(state), "fit"))).toBeNull()
			const { ticks, intervalMs } = computeTimeAxisTicks(state.viewport, state.traceStartMs, 580)
			expect(ticks.length).toBeGreaterThan(1)
			expect(
				await baselineDifference((h) => TimelineTimeAxis(h, chromeOf(state), ticks, intervalMs)),
			).toBeNull()
		}
	})

	it("the footer legend and the shortcuts sheet", async () => {
		const model = entered(RICH_TRACE)
		expect(await baselineDifference((h) => TimelineFooter(h, model.services, "shortcuts"))).toBeNull()
		expect(await baselineDifference((h) => TimelineShortcuts(h, "close"))).toBeNull()
	})
})

/** Long enough that the default expansion folds the deep chain. */
const LONG = traceOf([
	spanNode("root", 0, [
		chain("deep", 1, 8),
		...Arr.map(Arr.range(0, 23), (i) => spanNode(`f${Str.padStart(2, "0")(String(i))}`, 1)),
	]),
])

const SKEWED = traceOf([
	spanNode("root", 0, [spanNode("late", 1, [], { serviceName: "api", clockSkewMs: 36 })], {
		serviceName: "web",
	}),
])

describe("timeline parity", () => {
	const cases: ReadonlyArray<readonly [string, TraceData, string | null, string]> = [
		["a small trace, every parent open", SMALL_TRACE, null, "preset:service"],
		[
			"a rich trace with deep levels folded, a selection and color by status",
			RICH_TRACE,
			spanIdOf("deep9"),
			"preset:statusCode",
		],
		["a trace with clock skew, colored by a span attribute", SKEWED, null, "span:http.route"],
		["a long trace whose deep levels fold", LONG, null, "preset:spanKind"],
		["no spans", traceOf([]), null, "preset:service"],
	]
	for (const [name, trace, selectedSpanId, colorBy] of cases) {
		it(name, async () => {
			const traceStartTime = trace.traceStartTime ?? ""
			const want = await baselineHtml()
			if (trace === SKEWED) expect(Str.includes(">skew<")(want)).toBe(true)
			if (trace === LONG) expect(Str.includes(" of ")(want)).toBe(true)
			const got = await componentHtml(
				Timeline,
				{ trace, traceStartTime, selectedSpanId, colorBy, spanEvents: null, idPrefix: "t" },
				Layer.empty,
			)
			expect(firstDifference(want, got)).toBeNull()
		})
	}
})
