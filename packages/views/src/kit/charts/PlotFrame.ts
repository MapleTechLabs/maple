// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Mount, type View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { Option } from "effect"
import type { Message } from "../../charts/chart"
import { type ChartHostName, type ChartRenderer, PLOT_BOX_ATTRIBUTE } from "../../charts/chart-mounts"
import {
	CHART_LABEL_ATTRIBUTE,
	CHART_SPEC_ATTRIBUTE,
	type ChartSpec,
	encodeChartSpec,
} from "../../charts/chart-spec"
// The tooltip shell theming, imported here because every chart goes through the frame.
import "../../charts/plot/plot-tooltip.css"
import { Layer as OverlayLayer } from "../Layer"
import { FillRegion } from "../ScrollRegion"
import { HStack } from "../Stack"
import { styleText } from "../style-text"
import { MirrorTooltipBody, MountChart } from "./ChartMounts"

// `PlotFrame` (Effect UI), as `../../charts/plot-frame`: the plot box `MountChart` draws into, the
// plot anchor, an overlay, the tooltip holder, and the legend below or beside the plot. The chart's
// messages are the Foldkit chart `Message`s; the owner folds them with `../../charts/chart`'s `update`.

export interface PlotFrameInputs<M> {
	readonly chartId: string
	readonly spec: ChartSpec
	readonly ariaLabel: string
	/** Maps what the chart Mount reports (focus, tooltip, plot geometry) to the owner's message. */
	readonly onMessage: (message: Message) => M
	readonly renderer?: ChartRenderer | undefined
	readonly className?: string | undefined
	/** `null` (the Foldkit legend's `h.empty`) still draws the legend's box, empty. */
	readonly legend?: View.Content<M> | null | undefined
	readonly legendPlacement?: "top" | "bottom" | "right" | undefined
	readonly footer?: View.Content<M> | null | undefined
	readonly overlay?: View.Content<M> | null | undefined
	/** The chart reports its plot geometry (`Message.RenderedPlot`) so the owner can draw `overlay`. */
	readonly reportPlot?: boolean | undefined
	/** A named chart host (`ChartHostName`); the full host when absent. */
	readonly host?: ChartHostName | undefined
	/** The tooltip body for the current tooltip datum; `None` while the tooltip is hidden. */
	readonly tooltipBody: Option.Option<View.Content<M>>
}

/** The tooltip body, out of layout; its Mount copies it into the library's tooltip shell. */
const TooltipHolder = <M>(h: Html.H<M>, inputs: PlotFrameInputs<M>) =>
	h.div
		.attrs({ "data-chart-tooltip-holder": "", hidden: "" })
		.onMount(MirrorTooltipBody())
		.children(Option.getOrUndefined(inputs.tooltipBody))

const PlotBox = <M>(h: Html.H<M>, inputs: PlotFrameInputs<M>, renderer: ChartRenderer, sideLegend: boolean) =>
	FillRegion(h, { className: cn(sideLegend && "min-w-0") })
		.attrs({
			[PLOT_BOX_ATTRIBUTE]: "",
			[CHART_SPEC_ATTRIBUTE]: encodeChartSpec(inputs.spec),
			[CHART_LABEL_ATTRIBUTE]: inputs.ariaLabel,
		})
		.onMount(
			MountChart({
				chartId: inputs.chartId,
				ariaLabel: inputs.ariaLabel,
				renderer,
				reportPlot: inputs.reportPlot ?? false,
				...Option.match(Option.fromUndefinedOr(inputs.host), {
					onNone: () => undefined,
					onSome: (host) => ({ host }),
				}),
			}).pipe(Mount.map(inputs.onMessage)),
		)
		.children(
			h.div
				.attrs({ class: "ts-chart-host", style: styleText({ position: "relative", width: "100%" }) })
				.children(
					h.div.attrs({
						class: "ts-chart-surface",
						style: styleText({ width: "100%", height: "100%" }),
					}),
				),
			h.div.attrs({
				"data-chart-plot": "",
				"aria-hidden": "true",
				class: "pointer-events-none absolute top-0 left-0",
			}),
			inputs.overlay !== undefined &&
				OverlayLayer(h).attrs({ "data-chart-overlay": "" }).children(inputs.overlay),
			TooltipHolder(h, inputs),
		)

export const PlotFrame = <M>(h: Html.H<M>, inputs: PlotFrameInputs<M>) => {
	const renderer = inputs.renderer ?? "canvas"
	const legendPlacement = inputs.legendPlacement ?? "bottom"
	const sideLegend = legendPlacement === "right" && inputs.legend !== undefined
	const topLegend = legendPlacement === "top" && inputs.legend !== undefined
	const plot = PlotBox(h, inputs, renderer, sideLegend)
	return h.div
		.attrs({ "data-chart-host": renderer, class: cn("flex flex-col select-none", inputs.className) })
		.children(
			topLegend && h.div.class("max-h-[45%] shrink-0 overflow-auto").children(inputs.legend),
			sideLegend
				? HStack(h, { gap: "3", align: "stretch", grow: true, className: "min-h-0" })
						.attrs({ "data-chart-legend-row": "" })
						.children(
							plot,
							h.div.class("max-w-[45%] shrink-0 overflow-auto").children(inputs.legend),
						)
				: plot,
			inputs.legend !== undefined &&
				!sideLegend &&
				!topLegend &&
				h.div.class("max-h-[45%] shrink-0 overflow-auto").children(inputs.legend),
			inputs.footer !== undefined && h.div.class("shrink-0").children(inputs.footer),
		)
}
