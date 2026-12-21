// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { formatNumber, formatPercent } from "@maple/ui/lib/format"
import { fmtSpan } from "@maple/views/charts/funnel-dropoff-steps"
import * as Chart from "@maple/views/kit/charts/Chart"
import { FunnelChart } from "@maple/views/kit/charts/FunnelChart"
import { FunnelDropoffChart } from "@maple/views/kit/charts/FunnelDropoffChart"
import { Panel, PanelChartBody, PanelHeader } from "@maple/views/kit/Panel"
import { SegmentedSelect } from "@maple/views/kit/SegmentedSelect"
import { StatFigure } from "@maple/views/kit/StatFigure"
import { panelTitleStyles } from "@maple/views/kit/panel.styles"
import { Number as Num, Option, Schema } from "effect"
import { makeIsland } from "../../effect-island/island"
import { biggestDrop, FUNNEL } from "./live-product-data"

// The dashboard's Product analytics funnel over an invented signup week, drawn by the same
// `@maple/views` funnel views the page uses. Hover a column for its drop-off and timing.

const ChartView = Schema.Literals(["dropoff", "bars"])
type ChartView = typeof ChartView.Type

const LiveProductFunnelProps = Schema.Struct({})

const LiveProductFunnelModel = Schema.Struct({ chart: Chart.Model, chartView: ChartView })
type LiveProductFunnelModel = typeof LiveProductFunnelModel.Type

const LiveProductFunnelMessage = UiSchema.TaggedEnum({
	PickedChartViewChoice: { chartView: ChartView },
	GotChartMessage: { message: Chart.Message },
})
type LiveProductFunnelMessage = typeof LiveProductFunnelMessage.Type

type H = Html.H<LiveProductFunnelMessage>

const first = FUNNEL[0]
const last = FUNNEL[Num.decrement(FUNNEL.length)]
const entered = first?.value ?? 0
const converted = last?.value ?? 0

const Stats = (h: H) =>
	h.div.class("grid grid-cols-2 gap-x-6 gap-y-4 sm:grid-cols-4").children(
		StatFigure(h, { label: "Entered", value: formatNumber(entered), caption: "people reached step 1" }),
		StatFigure(h, {
			label: "Conversion",
			value: formatPercent(entered > 0 ? Num.divideUnsafe(converted, entered) : 0),
			caption: `${formatNumber(converted)} reached ${last?.name ?? ""}`,
		}),
		StatFigure(h, {
			label: "Time to convert",
			value: last?.sinceStartP50Ms === undefined ? "–" : fmtSpan(last.sinceStartP50Ms),
			caption: "median",
		}),
		Option.match(biggestDrop(FUNNEL), {
			onNone: () => null,
			onSome: (drop) =>
				StatFigure(h, {
					label: "Biggest drop",
					value: formatPercent(drop.share),
					caption: `before ${drop.name}`,
				}),
		}),
	)

const FunnelView = (h: H, model: LiveProductFunnelModel) => {
	const options = {
		model: model.chart,
		onMessage: (message: Chart.Message) => LiveProductFunnelMessage.GotChartMessage({ message }),
		data: FUNNEL,
		className: model.chartView === "dropoff" ? "h-72 min-w-[42rem]" : "h-72",
		isSingleHue: true,
	}
	if (model.chartView === "bars") return FunnelChart(h, options)
	// Keep every step reachable in narrow embeds. The dashboard chart otherwise hides
	// columns that don't fit, leaving the last steps out of the comparison.
	return h.div.class("@container").children(
		h.div
			.attrs({
				class: "overflow-x-auto rounded-sm focus-visible:outline-2 focus-visible:outline-ring",
				role: "region",
				"aria-label": "Signup funnel steps",
				tabindex: "0",
			})
			.children(FunnelDropoffChart(h, options)),
		h.p
			.class("mt-2 text-xs text-muted-foreground @min-[42rem]:hidden")
			.children("Scroll horizontally to compare all four steps."),
	)
}

const LiveProductFunnelRoot = Html.component({
	name: "LiveProductFunnel",
	props: LiveProductFunnelProps,
	model: LiveProductFunnelModel,
	message: LiveProductFunnelMessage,
}).make({
	init: () => ({ chart: Chart.init(), chartView: "dropoff" }),
	update: {
		// A new chart starts from an empty hover: the old one's hovered key means nothing to it.
		PickedChartViewChoice: ($, { chartView }) => $.evolve({ chart: Chart.init(), chartView }),
		GotChartMessage: ($, { message }) => $.evolve({ chart: Chart.update($.model.chart, message) }),
	},
	view: (h, model) =>
		h.div.class("live-frame").children(
			h.div
				.class("live-frame__head")
				.children(
					h.span("/product-analytics · funnels · last 7 days"),
					h.span.class("live-frame__live").children(h.span.class("live-frame__live-dot"), "DEMO"),
				),
			// The frame is set in mono for its head; the page inside reads in the product's face.
			h.div.class("grid grid-cols-1 gap-4 bg-background p-3 font-sans text-foreground sm:p-5").children(
				Stats(h),
				Panel(h).children(
					PanelHeader(h, {
						divided: false,
						className: "px-3 pt-2.5",
						content: [
							// `PanelTitle` as a span: the blog's article styles restyle every `h3` inside it.
							h.span.class(panelTitleStyles).children("Signup to paid plan, counted by person"),
							SegmentedSelect(h, {
								ariaLabel: "Chart",
								size: "sm",
								value: model.chartView,
								options: [
									{ value: "bars", label: "Bars" },
									{ value: "dropoff", label: "Drop-off" },
								],
								onChange: (chartView) =>
									LiveProductFunnelMessage.PickedChartViewChoice({ chartView }),
							}),
						],
					}),
					PanelChartBody(h).children(FunnelView(h, model)),
				),
			),
		),
})

export const LiveProductFunnel = makeIsland({
	component: LiveProductFunnelRoot,
	Props: LiveProductFunnelProps,
})
