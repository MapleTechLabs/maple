import { cn } from "@maple/ui/lib/utils"
import { Option } from "effect"
import type { Attribute, Html, HtmlBuilder } from "foldkit/html"
import type { Message } from "../chart"
import { CHART_LABEL_ATTRIBUTE, CHART_SPEC_ATTRIBUTE, type ChartSpec, encodeChartSpec } from "../chart-spec"
import { type ChartHostName, type ChartRenderer, PLOT_BOX_ATTRIBUTE } from "../chart-mounts"
import { PortalTooltipBody } from "./chart-mounts"
import { MountChart } from "./chart-mounts"
// The tooltip shell theming, imported here because every chart goes through the frame.
import "../plot/plot-tooltip.css"
import { layer } from "../../ui/layer"
import { fillRegion } from "../../ui/scroll-region"
import { hstack } from "../../ui/stack"

// `PlotFrame`. The markup and class composition are the React component's; the chart itself
// is mounted by `MountChart`.

export interface PlotFrameInputs {
	readonly chartId: string
	readonly spec: ChartSpec
	readonly ariaLabel: string
	readonly renderer?: ChartRenderer
	readonly className?: string | undefined
	readonly legend?: Html | undefined
	readonly legendPlacement?: "bottom" | "right"
	readonly footer?: Html
	readonly overlay?: Html | undefined
	/** The chart reports its plot geometry (`Message.RenderedPlot`) so the page can draw `overlay`. */
	readonly reportPlot?: boolean | undefined
	/** A named chart host (`ChartHostName`); the full host when absent. */
	readonly host?: ChartHostName
	/**
	 * `renderTooltipBody(...)` for the current tooltip datum, `None` while the tooltip is hidden. The
	 * body's root carries `portal`, the Mount that moves it into the library's tooltip shell.
	 */
	readonly tooltipBody: (portal: Attribute<Message>) => Option.Option<Html>
}

/** Renders the tooltip body out of layout; its portal Mount moves it into the tooltip shell. */
const tooltipHolder = (h: HtmlBuilder<Message>, inputs: PlotFrameInputs): Html =>
	h.div(
		[h.Hidden(true), h.DataAttribute("chart-tooltip-holder", "")],
		Option.toArray(inputs.tooltipBody(h.OnMount(PortalTooltipBody()))),
	)

// NOTE: the plot box and the side-legend row are separate view functions so their identities differ;
// as inline same-tag divs they would patch into each other when the legend moves beside the plot.
const plotBox = (
	h: HtmlBuilder<Message>,
	inputs: PlotFrameInputs,
	renderer: ChartRenderer,
	sideLegend: boolean,
): Html =>
	fillRegion(
		h,
		{
			className: cn(sideLegend && "min-w-0"),
			attributes: [
				h.Attribute(PLOT_BOX_ATTRIBUTE, ""),
				h.Attribute(CHART_SPEC_ATTRIBUTE, encodeChartSpec(inputs.spec)),
				h.Attribute(CHART_LABEL_ATTRIBUTE, inputs.ariaLabel),
				h.OnMount(
					MountChart({
						chartId: inputs.chartId,
						ariaLabel: inputs.ariaLabel,
						renderer,
						reportPlot: inputs.reportPlot ?? false,
						...(inputs.host === undefined ? undefined : { host: inputs.host }),
					}),
				),
			],
		},
		[
			h.div(
				[h.Class("ts-chart-host"), h.Style({ position: "relative", width: "100%" })],
				[h.div([h.Class("ts-chart-surface"), h.Style({ width: "100%", height: "100%" })])],
			),
			h.div([
				h.DataAttribute("chart-plot", ""),
				h.AriaHidden(true),
				h.Class("pointer-events-none absolute top-0 left-0"),
			]),
			...(inputs.overlay === undefined
				? []
				: [layer(h, { attributes: [h.DataAttribute("chart-overlay", "")] }, [inputs.overlay])]),
			tooltipHolder(h, inputs),
		],
	)

const sideLegendRow = (h: HtmlBuilder<Message>, plot: Html, legend: Html): Html =>
	hstack(
		h,
		{
			gap: "3",
			align: "stretch",
			grow: true,
			className: "min-h-0",
			attributes: [h.DataAttribute("chart-legend-row", "")],
		},
		[plot, h.div([h.Class("max-w-[45%] shrink-0 overflow-auto")], [legend])],
	)

export const plotFrame = (h: HtmlBuilder<Message>, inputs: PlotFrameInputs): Html => {
	const renderer = inputs.renderer ?? "canvas"
	const legendPlacement = inputs.legendPlacement ?? "bottom"
	const sideLegend = legendPlacement === "right" && inputs.legend !== undefined
	const hostClassName = cn("flex flex-col select-none", inputs.className)
	const plot = plotBox(h, inputs, renderer, sideLegend)

	return h.div(
		[h.DataAttribute("chart-host", renderer), h.Class(hostClassName)],
		[
			sideLegend && inputs.legend !== undefined ? sideLegendRow(h, plot, inputs.legend) : plot,
			...(inputs.legend !== undefined && !sideLegend
				? [h.div([h.Class("max-h-[45%] shrink-0 overflow-auto")], [inputs.legend])]
				: []),
			...(inputs.footer === undefined ? [] : [h.div([h.Class("shrink-0")], [inputs.footer])]),
		],
	)
}
