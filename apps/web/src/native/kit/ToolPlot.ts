// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "@effect/ui/html"
import type { Message as ChartMessage, Model as ChartModel } from "@maple/views/charts/chart"
import { ChartSpec } from "@maple/views/charts/chart-spec"
import { resolveColor } from "@maple/views/charts/theme-colors"
import { BucketTooltipOf } from "@maple/views/kit/charts/BucketTooltip"
import { PlotFrame } from "@maple/views/kit/charts/PlotFrame"
import { styleText } from "@maple/views/kit/style-text"
import { Array as Arr } from "effect"
import type { ToolPlotInputs } from "../../page/kit/tools/series-chart"

// A tool series plot (Effect UI), as `page/kit/tools/series-chart`'s `toolPlotView`: the lines at a
// fixed height, the crosshair and the bucket tooltip. The owner keeps the chart Model and folds its
// messages with `@maple/views/charts/chart`'s `update`.

export type { ToolPlotInputs } from "../../page/kit/tools/series-chart"

export const ToolPlot = <M>(
	h: Html.H<M>,
	options: ToolPlotInputs & Readonly<{ model: ChartModel; onMessage: (message: ChartMessage) => M }>,
) =>
	h.div.attrs({ class: "w-full", style: styleText({ height: `${options.height}px` }) }).children(
		PlotFrame(h, {
			chartId: options.chartId,
			className: "h-full w-full",
			ariaLabel: options.ariaLabel,
			onMessage: options.onMessage,
			spec: ChartSpec.ToolSeries({
				rows: options.rows,
				series: Arr.map(options.series, (entry) => ({
					key: entry.key,
					label: entry.label,
					color: resolveColor(options.theme, entry.token),
				})),
				chrome: {
					border: resolveColor(options.theme, "--border"),
					background: resolveColor(options.theme, "--background"),
				},
				format: options.format,
				tickCount: options.tickCount,
				marginTop: options.marginTop,
				timeZone: options.timeZone,
			}),
			tooltipBody: BucketTooltipOf(h, options.model.tooltip),
		}),
	)
