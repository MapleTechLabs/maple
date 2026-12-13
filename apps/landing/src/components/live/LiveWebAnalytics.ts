// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { PI, floor, sin } from "@maple/math"
import { Mount, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { ChartSpec } from "@maple/views/charts/chart-spec"
import { BucketTooltipOf } from "@maple/views/kit/charts/BucketTooltip"
import * as Chart from "@maple/views/kit/charts/Chart"
import { ResolveThemeColors, resolveColor, ThemeColors } from "@maple/views/kit/charts/ChartEnv"
import { PlotFrame } from "@maple/views/kit/charts/PlotFrame"
import { styleText } from "@maple/views/kit/style-text"
import { Number as Num, DateTime, Option, Schema, Array as Arr } from "effect"
import { makeIsland } from "../../effect-island/island"
import { gapMs, LinePreview, noise, PlotLayer, RunClock, SCRIPT_MS } from "./live-script"

/**
 * The Web Analytics page's traffic chart (`AnalyticsTraffic`, through the `analytics-traffic`
 * host) over an example week, with the totals above it. Visits land at uneven intervals; each
 * one adds a visitor and a few page views to the totals and to the newest bucket of the chart.
 */

const START_MS = Date.UTC(2026, 3, 27, 0, 0, 0)
const BUCKET_MS = Num.multiply(2, 3_600_000)
const BUCKETS = 84
const HEIGHT = 200
const VISITORS_TOKEN = "var(--chart-1)"
const PAGE_VIEWS_TOKEN = "var(--chart-2)"
const TOKENS = ["--border", "--background", VISITORS_TOKEN, PAGE_VIEWS_TOKEN]
/** The shortest and longest wait between two visits. */
const QUICK_MS = 240
const SLOW_MS = 2100
/** Nothing here eases, so the clock only has to notice a visit landing. */
const FRAME_MS = 100
/** People on the site right now stay within this range. */
const ONLINE = { atStart: 34, least: 26, most: 47 }

/** How busy bucket `index` is, 0 to 1: a day's rise and fall, quieter at the weekend. */
const busy = (index: number): number => {
	const day = floor(Num.divideUnsafe(index, 12))
	const hour = Num.divideUnsafe(Num.remainder(index, 12), 12)
	return Num.multiply(
		Num.sum(0.2, Num.multiply(0.8, Num.ReducerMax.combine(0, sin(Num.multiply(hour, PI))))),
		Num.remainder(day, 7) >= 5 ? 0.6 : 1,
	)
}

const visitorsAt = (index: number): number =>
	Num.round(Num.sum(Num.multiply(busy(index), 520), Num.multiply(noise(Num.increment(index)), 60)), 0)
const pageViewsAt = (index: number): number =>
	Num.round(Num.multiply(visitorsAt(index), Num.sum(3.6, noise(Num.sum(index, 301)))), 0)

/** The newest bucket as the frame opens: early in its two hours. */
const NEWEST_AT_START = { visitors: 96, pageViews: 340 }

/** Pages visit `index` reads, two to five. */
const pagesOf = (index: number): number => Num.sum(2, floor(Num.multiply(noise(Num.sum(index, 900)), 4)))

/** Whether visit `index` is someone arriving, someone leaving, or neither, for the online count. */
const onlineChangeOf = (index: number): number => {
	const roll = noise(Num.sum(index, 33))
	return roll < 0.22 ? 1 : roll > 0.82 ? -1 : 0
}

const pointsAt = (visits: number, pageViews: number) =>
	Arr.makeBy(BUCKETS, (index) => {
		const newest = index === Num.decrement(BUCKETS)
		return {
			bucket: DateTime.formatIso(
				DateTime.makeUnsafe(Num.sum(START_MS, Num.multiply(index, BUCKET_MS))),
			),
			primary: newest ? Num.sum(NEWEST_AT_START.visitors, visits) : visitorsAt(index),
			companion: newest ? Num.sum(NEWEST_AT_START.pageViews, pageViews) : pageViewsAt(index),
		}
	})

const sum = (values: ReadonlyArray<number>): number =>
	Arr.reduce(values, 0, (total, value) => Num.sum(total, value))

const count = (value: number): string => value.toLocaleString("en-US")

/** The totals over the week, as the tiles read them. */
const tilesAt = (model: Readonly<{ visits: number; pageViews: number; online: number }>) => {
	const points = pointsAt(model.visits, model.pageViews)
	const visitors = sum(Arr.map(points, (point) => point.primary))
	const pageViews = sum(Arr.map(points, (point) => point.companion))
	return [
		{ label: "Unique visitors", value: count(visitors) },
		{ label: "Page views", value: count(pageViews) },
		{
			label: "Pages / session",
			value: Num.divideUnsafe(pageViews, Num.multiply(visitors, 1.18)).toFixed(1),
		},
		{ label: "Online now", value: String(model.online) },
	]
}

const LiveWebAnalyticsProps = Schema.Struct({})

const LiveWebAnalyticsModel = Schema.Struct({
	/** Visits that have landed since the frame started, and the pages they read. */
	visits: Schema.Number,
	pageViews: Schema.Number,
	online: Schema.Number,
	/** Script time left until the next visit lands. */
	untilNextMs: Schema.Number,
	chart: Chart.Model,
	/** Read off the page once the island runs; the server renders the plain lines. */
	themeColors: Schema.Option(ThemeColors),
	/** The chart has drawn; until then the plain lines hold the box. */
	isChartDrawn: Schema.Boolean,
})
type LiveWebAnalyticsModel = typeof LiveWebAnalyticsModel.Type

const LiveWebAnalyticsMessage = UiSchema.TaggedEnum({
	Ticked: { byMs: Schema.Number },
	ResolvedThemeColors: { colors: ThemeColors },
	GotChartMessage: { message: Chart.Message },
})
type LiveWebAnalyticsMessage = typeof LiveWebAnalyticsMessage.Type

type H = Html.H<LiveWebAnalyticsMessage>

const spec = (model: LiveWebAnalyticsModel, colors: ThemeColors): ChartSpec =>
	ChartSpec.AnalyticsTraffic({
		points: pointsAt(model.visits, model.pageViews),
		series: [
			{ key: "companion", metric: "pageViews" },
			{ key: "primary", metric: "visitors" },
		],
		tickMetric: "pageViews",
		colors: {
			primary: resolveColor(colors, VISITORS_TOKEN),
			companion: resolveColor(colors, PAGE_VIEWS_TOKEN),
			border: resolveColor(colors, "--border"),
			background: resolveColor(colors, "--background"),
		},
		timeZone: "UTC",
		gradientPrefix: "landing-analytics",
		isNarrow: false,
	})

const Preview = (h: H, model: LiveWebAnalyticsModel) => {
	const points = pointsAt(model.visits, model.pageViews)
	return LinePreview(
		h,
		[
			{ values: Arr.map(points, (point) => point.companion), color: PAGE_VIEWS_TOKEN },
			{ values: Arr.map(points, (point) => point.primary), color: VISITORS_TOKEN },
		],
		"absolute inset-0 h-full w-full pt-1 pb-[26px] pl-[52px] pr-2",
	)
}

const ChartPlot = (h: H, model: LiveWebAnalyticsModel) =>
	Option.match(model.themeColors, {
		onNone: () => [],
		onSome: (colors) => [
			PlotFrame(h, {
				chartId: "landing-analytics",
				host: "analytics-traffic",
				spec: spec(model, colors),
				ariaLabel: "Unique visitors and page views over the last 7 days",
				className: "h-full",
				onMessage: (message) => LiveWebAnalyticsMessage.GotChartMessage({ message }),
				tooltipBody: BucketTooltipOf(h, model.chart.tooltip),
			}),
		],
	})

const Tiles = (h: H, model: LiveWebAnalyticsModel) =>
	h.div
		.class("border-border grid grid-cols-2 border-b sm:grid-cols-4")
		.children(
			Arr.map(tilesAt(model), (tile) =>
				h.div
					.class("border-border flex flex-col gap-1 border-r px-4 py-3 last:border-r-0")
					.key(tile.label)
					.children(
						h.span
							.class("text-fg-muted text-[10px] uppercase tracking-caption")
							.children(tile.label),
						h.span.class("text-fg text-lg font-medium tabular-nums").children(tile.value),
					),
			),
		)

const LegendEntry = (h: H, label: string, token: string) =>
	h.span
		.class("flex items-center gap-1.5")
		.key(label)
		.children(
			h.span
				.class("inline-block size-2 rounded-[2px]")
				.attr("style", styleText({ "background-color": token })),
			label,
		)

const LiveWebAnalyticsRoot = Html.component({
	name: "LiveWebAnalytics",
	props: LiveWebAnalyticsProps,
	model: LiveWebAnalyticsModel,
	message: LiveWebAnalyticsMessage,
}).make({
	init: () => ({
		visits: 0,
		pageViews: 0,
		online: ONLINE.atStart,
		untilNextMs: 700,
		chart: Chart.init(),
		themeColors: Option.none(),
		isChartDrawn: false,
	}),
	update: {
		Ticked: ($, { byMs }) => {
			const left = Num.subtract($.model.untilNextMs, byMs)
			if (left > 0) return $.evolve({ untilNextMs: left })
			const visits = Num.increment($.model.visits)
			return $.evolve({
				visits,
				pageViews: (pageViews) => Num.sum(pageViews, pagesOf(visits)),
				online: (online) =>
					Num.ReducerMin.combine(
						ONLINE.most,
						Num.ReducerMax.combine(ONLINE.least, Num.sum(online, onlineChangeOf(visits))),
					),
				untilNextMs: Num.sum(left, gapMs(visits, QUICK_MS, SLOW_MS)),
			})
		},
		ResolvedThemeColors: ($, { colors }) => $.evolve({ themeColors: Option.some(colors) }),
		GotChartMessage: ($, { message }) =>
			$.evolve({
				chart: Chart.update($.model.chart, message),
				isChartDrawn: (isDrawn) => isDrawn || message._tag === "CompletedMountChart",
			}),
	},
	view: (h, model) =>
		h.div.class("live-frame").children(
			h.div
				.class("live-frame__head")
				.children(
					h.span("web analytics · last 7 days"),
					h.span.class("live-frame__live").children(h.span.class("live-frame__live-dot"), "DEMO"),
				),
			Tiles(h, model),
			h.div
				.class("px-4 pt-3 pb-4")
				.onMount(
					RunClock({ everyMs: FRAME_MS, forMs: SCRIPT_MS }).pipe(
						Mount.map((byMs) => LiveWebAnalyticsMessage.Ticked({ byMs })),
					),
				)
				.children(
					h.div
						.class("text-fg-muted mb-2 flex gap-4 text-xs")
						.children(
							LegendEntry(h, "Unique visitors", VISITORS_TOKEN),
							LegendEntry(h, "Page views", PAGE_VIEWS_TOKEN),
						),
					h.div
						.class("relative w-full")
						.attr("style", styleText({ height: `${HEIGHT}px` }))
						.onMount(
							ResolveThemeColors({ tokens: TOKENS }).pipe(
								Mount.map(({ colors }) =>
									LiveWebAnalyticsMessage.ResolvedThemeColors({ colors }),
								),
							),
						)
						.children(
							model.isChartDrawn ? null : Preview(h, model),
							PlotLayer(h, model.isChartDrawn, ChartPlot(h, model)),
						),
				),
		),
})

export const LiveWebAnalytics = makeIsland({ component: LiveWebAnalyticsRoot, Props: LiveWebAnalyticsProps })
