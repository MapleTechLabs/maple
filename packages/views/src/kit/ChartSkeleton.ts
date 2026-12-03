// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "@effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { Array as Arr } from "effect"
import type { ChartSkeletonVariant } from "../ui/chart-skeleton.helpers"
import {
	DropoffGhost,
	FunnelGhost,
	GaugeGhost,
	HbarGhost,
	HeatmapGhost,
	PathsGhost,
	PieGhost,
	StatGhost,
} from "./ChartSkeletonShapes"
import { styleText } from "./style-text"

// The chart loading skeleton (Effect UI), in every ghost shape, as `../ui/chart-skeleton` draws it.
// `ChartLoading` is in `ChartState.ts`; the newer ghosts are in `ChartSkeletonShapes.ts`.

export type { ChartSkeletonVariant } from "../ui/chart-skeleton.helpers"

const STROKE = "var(--muted-foreground)"
const TREND = "M 2 72 L 20 52 L 38 64 L 56 30 L 74 46 L 98 16"

const GridLines = <M>(h: Html.H<M>) =>
	Arr.map([28, 52, 76], (y) =>
		h.line.attrs({
			x1: "0",
			y1: String(y),
			x2: "100",
			y2: String(y),
			stroke: STROKE,
			"stroke-opacity": "0.12",
			"stroke-width": "1",
			"vector-effect": "non-scaling-stroke",
		}),
	)

/** The line and area ghosts: grid lines, the trend, and the area fill under it. */
const TrendGhost = <M>(h: Html.H<M>, variant: "line" | "area") =>
	h.svg.attrs({ viewBox: "0 0 100 100", preserveAspectRatio: "none", class: "h-full w-full p-1" }).children(
		GridLines(h),
		variant === "area" &&
			h.path.attrs({ d: `${TREND} L 98 100 L 2 100 Z`, fill: STROKE, "fill-opacity": "0.12" }),
		h.path.attrs({
			d: TREND,
			fill: "none",
			stroke: STROKE,
			"stroke-opacity": "0.5",
			"stroke-width": "2",
			"stroke-linecap": "round",
			"stroke-linejoin": "round",
			"vector-effect": "non-scaling-stroke",
		}),
	)

const BAR_HEIGHTS = [46, 70, 34, 86, 56, 96, 62]
const HISTOGRAM_HEIGHTS = [14, 28, 46, 68, 86, 96, 84, 64, 42, 26, 13]

/** Ghost columns. */
const Bars = <M>(h: Html.H<M>, heights: ReadonlyArray<number>) =>
	Arr.map(heights, (height) =>
		h.div.attrs({
			class: "flex-1 rounded-xs bg-foreground/15",
			style: styleText({ height: `${height}%` }),
		}),
	)

const BarGhost = <M>(h: Html.H<M>, variant: "bar" | "histogram") =>
	variant === "bar"
		? h.div.class("flex h-full w-full items-end gap-1.5 p-3").children(Bars(h, BAR_HEIGHTS))
		: h.div.class("flex h-full w-full items-end gap-1 p-3").children(Bars(h, HISTOGRAM_HEIGHTS))

const GhostOf = <M>(h: Html.H<M>, variant: ChartSkeletonVariant) => {
	switch (variant) {
		case "line":
		case "area":
			return TrendGhost(h, variant)
		case "bar":
		case "histogram":
			return BarGhost(h, variant)
		case "heatmap":
			return HeatmapGhost(h)
		case "hbar":
			return HbarGhost(h)
		case "funnel":
			return FunnelGhost(h)
		case "funnel-dropoff":
			return DropoffGhost(h)
		case "paths":
			return PathsGhost(h)
		case "pie":
			return PieGhost(h)
		case "gauge":
			return GaugeGhost(h)
		case "stat":
			return StatGhost(h)
	}
}

/** `ChartSkeleton`: the ghost shape matching what will replace it, under one shared sweep. */
export const ChartSkeleton = <M>(h: Html.H<M>, variant: ChartSkeletonVariant, className?: string) =>
	h.div
		.attrs({
			class: cn(
				"chart-skeleton relative flex h-full w-full items-center justify-center overflow-hidden",
				className,
			),
			"data-slot": "chart-skeleton",
			"aria-hidden": "true",
		})
		.children(GhostOf(h, variant))
