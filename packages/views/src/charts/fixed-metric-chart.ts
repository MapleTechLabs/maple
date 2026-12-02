import { Option } from "effect"
import { Submodel } from "foldkit"
import type { Html } from "foldkit/html"
import type { Message, Model } from "./chart"
import type { ChartSpec } from "./chart-spec"
import { bucketTooltipBody } from "./foldkit/bucket-tooltip"
import { plotFrame } from "./foldkit/plot-frame"

// The plot frame of the throughput, error rate and latency charts, with the bucket tooltip.
// Embed it with `h.submodel`; the definition is built in the Mount.

export interface FixedMetricChartInputs {
	readonly chartId: string
	readonly ariaLabel: string
	readonly spec: Extract<ChartSpec, { readonly _tag: "FixedMetric" }>
	readonly className?: string
	/** The legend strip under the plot. */
	readonly legend?: Html
	/** Drawn over the plot (deploy markers); `reportPlot` makes the chart report its geometry for it. */
	readonly overlay?: Html
	readonly reportPlot?: boolean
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
