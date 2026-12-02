import { Effect, Schema } from "effect"
import { Mount } from "foldkit"
import { Message } from "../chart"
import {
	ChartHostName,
	ChartRenderer,
	PLOT_BOX_ATTRIBUTE,
	chartHostStream,
	measureContainerStream,
} from "../chart-mounts"

// The Foldkit Mounts, for the Foldkit chart views the labs still draw; native code issues `kit/charts/ChartMounts`. Goes with them.

/**
 * The chart on the plot box: measures the box's height, mounts `@tanstack/charts` into
 * `.ts-chart-surface`, keeps the plot anchor
 * on the scene's plot rect, and follows the box's `data-chart-spec` (a MutationObserver picks up
 * each new definition). Focus and tooltip changes become Messages.
 */
export const MountChart = /* @__PURE__ */ Mount.defineStream("MountChart", {
	args: {
		chartId: Schema.String,
		ariaLabel: Schema.String,
		renderer: ChartRenderer,
		/** Report the plot rect and time axis (`RenderedPlot`) for an overlay. */
		reportPlot: Schema.Boolean,
		/** A host registered under this name (`registerChartHost`) instead of the full one. */
		host: Schema.optional(ChartHostName),
	},
	messages: [
		Message.cases.CompletedMountChart,
		Message.cases.FailedMountChart,
		Message.cases.RenderedPlot,
		Message.cases.ChangedChartFocus,
		Message.cases.SelectedChartPoint,
		Message.cases.ChangedChartTooltip,
		Message.cases.ToggledLegendSeries,
	],
	execute: ({ element, chartId, ariaLabel, renderer, reportPlot, host }) =>
		chartHostStream(element, { chartId, ariaLabel, renderer, reportPlot, host }),
})

/**
 * `createPortal(renderTooltipBody(...), target.element)`: moves the tooltip body the view renders
 * into the body element the library's tooltip shell created in this chart's surface.
 */
export const PortalTooltipBody = /* @__PURE__ */ Mount.define("PortalTooltipBody", {
	messages: [Message.cases.CompletedPortalTooltipBody],
	execute: ({ element }) =>
		Effect.gen(function* () {
			yield* Effect.acquireRelease(
				Effect.sync(() =>
					element.parentElement
						?.closest(`[${PLOT_BOX_ATTRIBUTE}]`)
						?.querySelector(".ts-chart-tooltip__body")
						?.appendChild(element),
				),
				() => Effect.sync(() => element.remove()),
			)
			return Message.CompletedPortalTooltipBody()
		}),
})

/** `useContainerSize(containerRef)`: the container's rounded width, on mount and on every resize. */
export const MeasureChartContainer = /* @__PURE__ */ Mount.defineStream("MeasureChartContainer", {
	messages: [Message.cases.ResizedChartContainer],
	execute: ({ element }) => measureContainerStream(element),
})
