// @effect-diagnostics experimentalApiUsage:off
import { Array as Arr, Layer, String as Str } from "effect"
import type { HtmlBuilder } from "foldkit/html"
import { describe, expect, it } from "vitest"
import { chain, RICH_TRACE, SMALL_TRACE, spanIdOf, spanNode, traceOf } from "../../fixtures/trace-fixture"
import { componentHtml, firstDifference, foldkitHtml, parityDifference } from "../../parity/render"
import { barsOf } from "../../traces/timeline/derive"
import { Message } from "../../traces/timeline/message"
import type { Model } from "../../traces/timeline/model"
import { init, update } from "../../traces/timeline/update"
import { view } from "../../traces/timeline/view"
import { minimap, searchBar, timeAxis } from "../../traces/timeline/view-chrome"
import { footer, shortcutsOverlay } from "../../traces/timeline/view-footer"
import { timelineRow } from "../../traces/timeline/view-row"
import type { SpanEvents, TraceData } from "../../traces/trace-data"
import { computeTimeAxisTicks } from "../../traces/timeline/layout"
import { Timeline } from "./Timeline"
import {
	type TimelineChromeState,
	TimelineMinimap,
	TimelineSearchBar,
	TimelineTimeAxis,
} from "./TimelineChrome"
import { TimelineFooter, TimelineShortcuts } from "./TimelineFooter"
import { TimelineRow } from "./TimelineRow"

type H = HtmlBuilder<Message>

const EVENTS: SpanEvents = {
	[spanIdOf("http")]: [
		{ name: "exception", offsetMs: 4 },
		{ name: "", offsetMs: 12 },
	],
}

const entered = (trace: TraceData, colorBy = "preset:service"): Model =>
	init({
		trace,
		traceStartTime: trace.traceStartTime ?? "",
		selectedSpanId: null,
		colorBy,
		spanEvents: EVENTS,
	}).model

const measured = (model: Model): Model =>
	update(model, Message.MeasuredScroller({ width: 900, height: 400 })).model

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
		const expanded = update(model, Message.ClickedExpandAll()).model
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
			expect(
				await parityDifference(
					(h) => timelineRow(h as H, bar, state),
					(h) => TimelineRow(h, bar, state, ROW_EVENTS),
				),
			).toBeNull()
		}
	})
})

describe("timeline chrome parity", () => {
	it("the search bar idle, searching, and stepping through matches", async () => {
		const model = measured(entered(SMALL_TRACE))
		const searched = update(model, Message.ChangedSearch({ query: "span" })).model
		const stepped = update(searched, Message.PressedSearchKey({ key: "Enter", isShift: false })).model
		for (const state of [model, searched, stepped]) {
			const events = { changedSearch: () => "q", pressedSearchKey: () => "k", clickedClearSearch: "x" }
			expect(
				await parityDifference(
					(h) => searchBar(h as H, state, 2, 4),
					(h) => TimelineSearchBar(h, chromeOf(state), 2, 4, events),
				),
			).toBeNull()
		}
	})

	it("the minimap and the time axis, fitted and zoomed, in each color scheme", async () => {
		const model = measured(entered(RICH_TRACE))
		const zoomed = update(model, Message.PressedTimelineKey({ key: "w", isShift: true })).model
		for (const state of [model, zoomed, measured(entered(RICH_TRACE, "preset:statusCode"))]) {
			expect(
				await parityDifference(
					(h) => minimap(h as H, state),
					(h) => TimelineMinimap(h, chromeOf(state), "fit"),
				),
			).toBeNull()
			const { ticks, intervalMs } = computeTimeAxisTicks(state.viewport, state.traceStartMs, 580)
			expect(ticks.length).toBeGreaterThan(1)
			expect(
				await parityDifference(
					(h) => timeAxis(h as H, state, ticks, intervalMs),
					(h) => TimelineTimeAxis(h, chromeOf(state), ticks, intervalMs),
				),
			).toBeNull()
		}
	})

	it("the footer legend and the shortcuts sheet", async () => {
		const model = entered(RICH_TRACE)
		expect(
			await parityDifference(
				(h) => footer(h as H, model),
				(h) => TimelineFooter(h, model.services, "shortcuts"),
			),
		).toBeNull()
		expect(
			await parityDifference(
				(h) => shortcutsOverlay(h as H),
				(h) => TimelineShortcuts(h, "close"),
			),
		).toBeNull()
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
			const want = await foldkitHtml((h) =>
				view(
					init({ trace, traceStartTime, selectedSpanId, colorBy, spanEvents: null }).model,
					{ idPrefix: "t" },
					h as H,
				),
			)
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
