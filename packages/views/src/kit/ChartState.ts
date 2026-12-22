import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { Array as Arr, Option } from "effect"
import type { LoadFailure } from "../data/load-failure"
import { ChartSkeleton, type ChartSkeletonVariant } from "./ChartSkeleton"
import { ErrorState } from "./ErrorState"
import { styleText } from "./style-text"

// A chart's loading, empty and error states (Effect UI), standalone (no `ChartPlotArea`): an
// explicit height, else the parent owns it. Drawn as `../ui/chart-state` draws them.

const MESSAGE_BASE = "flex items-center justify-center px-3 text-center font-mono text-2xs"

type BoxOptions = Readonly<{ height?: number | undefined; className?: string | undefined }>

const StateBox = <M>(h: Html.H<M>, options: BoxOptions) =>
	h.div.attrs({
		class: cn("w-full", options.height === undefined && "h-full", options.className),
		style: Option.getOrUndefined(
			Option.map(Option.fromUndefinedOr(options.height), (height) =>
				styleText({ height: `${height}px` }),
			),
		),
	})

/** Three gridlines and a dashed baseline, masked out behind the message. */
const EmptyAxes = <M>(h: Html.H<M>) =>
	h.svg
		.attrs({
			"aria-hidden": "true",
			viewBox: "0 0 100 100",
			preserveAspectRatio: "none",
			class: "text-current pointer-events-none absolute inset-0 h-full w-full [mask-image:radial-gradient(ellipse_60%_55%_at_center,transparent_45%,black_90%)]",
		})
		.children(
			Arr.map([20, 44, 68], (y) =>
				h.line.attrs({
					x1: "0",
					y1: String(y),
					x2: "100",
					y2: String(y),
					stroke: "currentColor",
					"stroke-opacity": "0.14",
					"stroke-width": "1",
					"vector-effect": "non-scaling-stroke",
				}),
			),
			h.line.attrs({
				x1: "0",
				y1: "92",
				x2: "100",
				y2: "92",
				stroke: "currentColor",
				"stroke-opacity": "0.4",
				"stroke-width": "1",
				"stroke-dasharray": "3 4",
				"vector-effect": "non-scaling-stroke",
			}),
		)

/** An ordinary "nothing to draw" outcome, muted. The children are the message. */
export const ChartEmpty = <M, const C extends View.Children<M>>(
	h: Html.H<M>,
	options: BoxOptions & Readonly<{ hint?: string | undefined }>,
	children: C,
) =>
	StateBox(h, {
		height: options.height,
		className: cn(
			MESSAGE_BASE,
			"relative text-muted-foreground",
			options.height === undefined && "min-h-[120px]",
			options.className,
		),
	}).children(
		EmptyAxes(h),
		h.div
			.class("relative flex max-w-full flex-col items-center gap-1")
			.children(
				h.span.class("text-foreground-soft").children(children),
				options.hint !== undefined &&
					h.span
						.class("max-w-full text-3xs break-words text-foreground-subtle")
						.children(options.hint),
			),
	)

/** A chart whose query failed. `title` names the metric; `quiet` is one line, for a short box. */
export const ChartError = <M>(
	h: Html.H<M>,
	options: BoxOptions &
		Readonly<{
			failure: LoadFailure
			title: string
			onRetry?: M | undefined
			quiet?: boolean | undefined
		}>,
) =>
	StateBox(h, {
		height: options.height,
		className: cn("flex items-center justify-center px-3", options.className),
	}).children(
		ErrorState(h, {
			failure: options.failure,
			title: options.title,
			onRetry: options.onRetry,
			variant: options.quiet === true ? "quiet" : "inline",
			className: options.quiet === true ? undefined : "py-0",
		}),
	)

/** Loading outside a `ChartPlotArea`: an explicit height, else the parent owns it. */
export const ChartLoading = <M>(
	h: Html.H<M>,
	options: BoxOptions & Readonly<{ variant: ChartSkeletonVariant }>,
) => StateBox(h, options).children(ChartSkeleton(h, options.variant))

/** Reserves the plot box; the caller adds the states that fill it. */
export const ChartPlotArea = <M>(h: Html.H<M>, height: number, className?: string) =>
	h.div.attrs({
		class: cn("w-full", className),
		style: styleText({ height: `${height}px` }),
		"data-slot": "chart-plot-area",
	})
