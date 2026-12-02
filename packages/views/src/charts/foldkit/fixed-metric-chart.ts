import { Option } from "effect"
import { Submodel } from "foldkit"
import type { Message, Model } from "../chart"
import { bucketTooltipBody } from "./bucket-tooltip"
import { plotFrame } from "./plot-frame"
import type { Html } from "foldkit/html"
import type { FixedMetricChartInputs as PlotInputs } from "../fixed-metric-chart"

// The Foldkit view, for the Foldkit labs and `page/*` modules that still draw it; native code draws the kit twin in `kit/charts`. Goes with them.

export type FixedMetricChartInputs = PlotInputs & {
	/** The legend strip under the plot. */
	readonly legend?: Html
	/** Drawn over the plot (deploy markers); `reportPlot` makes the chart report its geometry for it. */
	readonly overlay?: Html
}

export const view = /* @__PURE__ */ Submodel.defineView<Model, Message, FixedMetricChartInputs>(
	(model, inputs, h) =>
		plotFrame(h, {
			chartId: inputs.chartId,
			spec: inputs.spec,
			ariaLabel: inputs.ariaLabel,
			className: inputs.className,
			legend: inputs.legend,
			overlay: inputs.overlay,
			reportPlot: inputs.reportPlot,
			tooltipBody: (portal) =>
				Option.flatMap(model.tooltip, (tooltip) =>
					tooltip._tag === "Bucket"
						? Option.some(bucketTooltipBody(h, tooltip, portal))
						: Option.none(),
				),
		}),
)
