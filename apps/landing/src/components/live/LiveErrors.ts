// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { floor } from "@maple/math"
import { Mount, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { ChartSpec } from "@maple/views/charts/chart-spec"
import { BucketTooltipOf } from "@maple/views/kit/charts/BucketTooltip"
import * as Chart from "@maple/views/kit/charts/Chart"
import { ResolveThemeColors, resolveColor, ThemeColors } from "@maple/views/kit/charts/ChartEnv"
import { PlotFrame } from "@maple/views/kit/charts/PlotFrame"
import { styleText } from "@maple/views/kit/style-text"
import { Number as Num, DateTime, Option, Schema, Array as Arr } from "effect"
import { makeIsland } from "../../effect-island/island"
import { follow, gapMs, noise, PlotLayer, RunClock, SCRIPT_MS } from "./live-script"

/**
 * One issue taking events: the dashboard's occurrence chart (`Occurrences`, through the
 * `occurrences` host) over an example day. Events land at uneven intervals; each one counts at
 * once, slides into the list and eases onto the newest hour's bar. The event count climbs and the
 * issue count does not, which is what grouping means.
 */

const START_MS = Date.UTC(2026, 4, 2, 13, 0, 0)
const HOUR_MS = 3_600_000
const HOURS = 24
const HEIGHT = 132
const ERROR_TOKEN = "--severity-error"
/** Events at the first frame. */
const EVENTS_AT_START = 142
const NEWEST_HOUR_AT_START = 9
/** The shortest and longest wait between two events, and how many events it takes for waits to double. */
const QUICK_MS = 380
const SLOW_MS = 3400
const EVENTS_TO_HALVE_THE_RATE = 30
/** Thirty frames a second: plenty for a bar easing up a few pixels. */
const FRAME_MS = 30
const SERVICES = ["checkout-api", "payment-svc", "order-worker"] as const
/** Rows the list shows, and the one more it keeps so a row can slide out as one slides in. */
const ROWS_SHOWN = 3
const ROW_HEIGHT_PX = 33

/** Events in hour `index` of the day: a quiet issue that got loud in the last three hours. */
const countAt = (index: number): number =>
	Num.round(
		Num.sum(
			Num.sum(1, Num.multiply(noise(Num.increment(index)), 3)),
			index >= Num.subtract(HOURS, 4)
				? Num.multiply(Num.subtract(index, Num.subtract(HOURS, 5)), 9)
				: 0,
		),
		0,
	)

/** The day's hours; `onNewestBar` is how many of the arrived events the newest bar has taken on. */
const pointsAt = (onNewestBar: number) =>
	Arr.makeBy(HOURS, (index) => ({
		bucket: DateTime.formatIso(DateTime.makeUnsafe(Num.sum(START_MS, Num.multiply(index, HOUR_MS)))),
		count: index === Num.decrement(HOURS) ? Num.sum(NEWEST_HOUR_AT_START, onNewestBar) : countAt(index),
	}))

const hex = (seed: number): string =>
	floor(Num.multiply(noise(seed), 0xffffff))
		.toString(16)
		.padStart(6, "0")

const FIRST_EVENT_MS = Date.UTC(2026, 4, 3, 12, 10, 0)

/** The newest events, newest first. Event `n` is always the same event. */
const eventsAt = (arrived: number) =>
	Arr.makeBy(Num.increment(ROWS_SHOWN), (offset) => {
		const n = Num.subtract(Num.sum(EVENTS_AT_START, arrived), offset)
		return {
			n,
			time: DateTime.formatIso(
				DateTime.makeUnsafe(
					Num.sum(
						Num.sum(FIRST_EVENT_MS, Num.multiply(Num.subtract(n, EVENTS_AT_START), 3000)),
						floor(Num.multiply(noise(n), 2000)),
					),
				),
			).slice(11, 19),
			service: SERVICES[Num.remainder(n, SERVICES.length)] ?? SERVICES[0],
			trace: `${hex(n)}${hex(Num.sum(n, 500)).slice(0, 2)}`,
			/** An event that landed while the frame ran slides in; the ones it opened with are just there. */
			landed: offset === 0 && arrived > 0,
		}
	})

const LiveErrorsProps = Schema.Struct({})

const LiveErrorsModel = Schema.Struct({
	/** Events that have landed since the frame started. */
	arrived: Schema.Number,
	/** `arrived` as the newest bar shows it: it eases up to each new event. */
	onBar: Schema.Number,
	/** Script time left until the next event lands. */
	untilNextMs: Schema.Number,
	chart: Chart.Model,
	/** Read off the page once the island runs; the server renders plain bars. */
	themeColors: Schema.Option(ThemeColors),
	/** The chart has drawn; until then the plain bars hold the box. */
	isChartDrawn: Schema.Boolean,
})
type LiveErrorsModel = typeof LiveErrorsModel.Type

const LiveErrorsMessage = UiSchema.TaggedEnum({
	Ticked: { byMs: Schema.Number },
	ResolvedThemeColors: { colors: ThemeColors },
	GotChartMessage: { message: Chart.Message },
})
type LiveErrorsMessage = typeof LiveErrorsMessage.Type

type H = Html.H<LiveErrorsMessage>

/** The day's hours as plain bars, inset like the chart's plot area: what a reader without JavaScript sees. */
const Preview = (h: H, onBar: number) => {
	const points = pointsAt(onBar)
	const max = Num.ReducerMax.combineAll([1, ...Arr.map(points, (point) => point.count)])
	return h.div
		.class("live-plot-preview absolute inset-0 flex items-end gap-1 pt-2 pb-[22px] pl-11 pr-1")
		.attr("aria-hidden", "true")
		.children(
			Arr.map(points, (point) =>
				h.div
					.class("min-w-0 flex-1 rounded-[2px]")
					.key(point.bucket)
					.attr(
						"style",
						styleText({
							height: `${Num.multiply(Num.divideUnsafe(point.count, max), 100)}%`,
							"background-color": `var(${ERROR_TOKEN})`,
						}),
					),
			),
		)
}

const ChartPlot = (h: H, model: LiveErrorsModel) =>
	Option.match(model.themeColors, {
		onNone: () => [],
		onSome: (colors) => [
			PlotFrame(h, {
				chartId: "landing-errors",
				host: "occurrences",
				spec: ChartSpec.Occurrences({
					// A twentieth of an event is under a pixel: most frames hand the chart the same spec.
					points: pointsAt(Num.divideUnsafe(Num.round(Num.multiply(model.onBar, 20), 0), 20)),
					color: resolveColor(colors, ERROR_TOKEN),
					timeZone: "UTC",
				}),
				ariaLabel: "Occurrences of the issue per hour over the last 24 hours",
				className: "h-full",
				onMessage: (message) => LiveErrorsMessage.GotChartMessage({ message }),
				tooltipBody: BucketTooltipOf(h, model.chart.tooltip),
			}),
		],
	})

const Figure = (h: H, label: string, value: string) =>
	h.div
		.class("flex flex-col gap-0.5")
		.key(label)
		.children(
			h.span.class("text-fg-muted text-[10px] uppercase tracking-caption").children(label),
			h.span.class("text-fg text-base font-medium tabular-nums").children(value),
		)

const Events = (h: H, arrived: number) =>
	h.div
		.class("border-border overflow-hidden border-t")
		.attr("style", styleText({ height: `${Num.multiply(ROWS_SHOWN, ROW_HEIGHT_PX)}px` }))
		.children(
			Arr.map(eventsAt(arrived), (event) =>
				h.div
					.class(
						cn(
							"border-border flex items-center gap-3 border-b px-4 text-xs",
							event.landed && "live-row-in",
						),
					)
					.key(String(event.n))
					.attr(
						"style",
						styleText({ height: `${ROW_HEIGHT_PX}px`, "--live-row": `${ROW_HEIGHT_PX}px` }),
					)
					.children(
						h.span.class("text-fg-muted tabular-nums").children(event.time),
						h.span.class("text-fg min-w-0 flex-1 truncate").children(event.service),
						h.span.class("text-fg-muted shrink-0").children(`trace ${event.trace}`),
					),
			),
		)

const LiveErrorsRoot = Html.component({
	name: "LiveErrors",
	props: LiveErrorsProps,
	model: LiveErrorsModel,
	message: LiveErrorsMessage,
}).make({
	init: () => ({
		arrived: 0,
		onBar: 0,
		untilNextMs: 900,
		chart: Chart.init(),
		themeColors: Option.none(),
		isChartDrawn: false,
	}),
	update: {
		Ticked: ($, { byMs }) => {
			const left = Num.subtract($.model.untilNextMs, byMs)
			const lands = left <= 0
			const arrived = lands ? Num.increment($.model.arrived) : $.model.arrived
			// The burst tails off: each event makes the next a little slower to come.
			const thinning = Num.sum(1, Num.divideUnsafe(arrived, EVENTS_TO_HALVE_THE_RATE))
			return $.evolve({
				arrived,
				onBar: (onBar) => follow(onBar, arrived, byMs),
				untilNextMs: lands
					? Num.sum(left, Num.multiply(gapMs(arrived, QUICK_MS, SLOW_MS), thinning))
					: left,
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
					h.span("errors · issue"),
					h.span.class("live-frame__live").children(h.span.class("live-frame__live-dot"), "DEMO"),
				),
			h.div
				.class("px-4 pt-3.5 pb-3")
				.onMount(
					RunClock({ everyMs: FRAME_MS, forMs: SCRIPT_MS }).pipe(
						Mount.map((byMs) => LiveErrorsMessage.Ticked({ byMs })),
					),
				)
				.children(
					h.div
						.class("mb-3 flex min-w-0 items-baseline gap-2 text-sm")
						.children(
							h.span.class("text-fg shrink-0 font-medium").children("UpstreamError"),
							h.span.class("text-fg-muted truncate").children("payment-svc returned 500"),
						),
					h.div
						.class("mb-3 flex gap-8")
						.children(
							Figure(h, "events", String(Num.sum(EVENTS_AT_START, model.arrived))),
							Figure(h, "issues", "1"),
							Figure(h, "services", String(SERVICES.length)),
						),
					h.div
						.class("relative w-full")
						.attr("style", styleText({ height: `${HEIGHT}px` }))
						.onMount(
							ResolveThemeColors({ tokens: [ERROR_TOKEN] }).pipe(
								Mount.map(({ colors }) => LiveErrorsMessage.ResolvedThemeColors({ colors })),
							),
						)
						.children(
							model.isChartDrawn ? null : Preview(h, model.arrived),
							PlotLayer(h, model.isChartDrawn, ChartPlot(h, model)),
						),
				),
			Events(h, model.arrived),
		),
})

export const LiveErrors = makeIsland({ component: LiveErrorsRoot, Props: LiveErrorsProps })
