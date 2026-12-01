// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Component, Mount } from "@effect/ui"
import { Array as Arr, Effect, Schema } from "effect"
import {
	ChartHostName,
	ChartRenderer,
	chartHostStream,
	measureContainerStream,
	PLOT_BOX_ATTRIBUTE,
} from "../../charts/chart-mounts"

// The chart Mounts (Effect UI), running the bodies `../../charts/chart-mounts` runs: one
// `@tanstack/charts` adapter per plot box, created on mount, updated in place on every new
// `data-chart-spec` or height, destroyed on unmount. Each resolves to a chart `Message`.

export {
	ChartHostName,
	ChartRenderer,
	type ChartMountMessage,
	PLOT_BOX_ATTRIBUTE,
	registerChartHost,
} from "../../charts/chart-mounts"

/**
 * The chart on the plot box. The spec and label ride on the box's attributes, not on the args,
 * so a new definition updates the drawn chart instead of remounting it.
 */
export const MountChart = Mount.makeStream(
	"MountChart",
	{
		args: {
			chartId: Schema.String,
			ariaLabel: Schema.String,
			renderer: ChartRenderer,
			/** Report the plot rect and time axis (`RenderedPlot`) for an overlay. */
			reportPlot: Schema.Boolean,
			/** A host registered under this name (`registerChartHost`) instead of the full one. */
			host: Schema.optional(ChartHostName),
		},
	},
	(element: HTMLElement, args) => chartHostStream(element, args),
)

/** `useContainerSize(containerRef)`: the container's rounded size, on mount and on every resize. */
export const MeasureChartContainer = Mount.makeStream("MeasureChartContainer", {}, (element: HTMLElement) =>
	measureContainerStream(element),
)

const TOOLTIP_BODY_SELECTOR = ".ts-chart-tooltip__body"

/** Copies the holder's body into the library's tooltip shell, or empties the shell. */
const mirror = (holder: HTMLElement) => {
	const shell = holder.closest(`[${PLOT_BOX_ATTRIBUTE}]`)?.querySelector(TOOLTIP_BODY_SELECTOR)
	shell?.replaceChildren(...Arr.map(Arr.fromIterable(holder.childNodes), (node) => node.cloneNode(true)))
}

/**
 * `createPortal(renderTooltipBody(...), target.element)`, on the tooltip holder. Effect UI removes
 * a node from the parent it drew it in, so the body stays in its hidden holder and the shell shows
 * a copy, kept in step with every change the view makes to the body.
 */
export const MirrorTooltipBody = Mount.make("MirrorTooltipBody", {}, (holder: HTMLElement) =>
	Effect.acquireRelease(
		Effect.sync(() => {
			mirror(holder)
			const observer = new MutationObserver(() => mirror(holder))
			observer.observe(holder, {
				subtree: true,
				childList: true,
				characterData: true,
				attributes: true,
			})
			return observer
		}),
		(observer) => Effect.sync(() => observer.disconnect()),
	).pipe(Effect.andThen(Effect.never), Effect.scoped, Effect.as(Component.noop)),
)
