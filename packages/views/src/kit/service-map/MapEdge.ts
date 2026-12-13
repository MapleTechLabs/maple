// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Number as Num, Array as Arr } from "effect"
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { errorRateClass, errorRateLevel } from "@maple/ui/lib/error-rate"
import { formatErrorRate, formatNumber } from "@maple/ui/lib/format"
import type { XY } from "../../service-map/xyflow/geometry"
import type { DrawableEdge } from "../../service-map/map/layers"
import { arrowBase, arrowPath, arrowColor, trafficAccent } from "../../service-map/map/edge"
import { rateText } from "../../service-map/map/node-card"
import { styleText } from "../style-text"

// Service map connections with directional arrows and per-second traffic labels.

/** Four bars compare call rates even when motion is disabled. */
const signal = <M>(h: Html.H<M>, relativeRate: number, color: string) => {
	const active =
		relativeRate > 0 ? Num.ReducerMax.combine(1, Num.round(Num.multiply(relativeRate, 4), 0)) : 0
	return h.svg
		.attrs({
			style: styleText({ position: "static" }),
			"aria-hidden": "true",
			width: "13",
			height: "11",
			viewBox: "0 0 13 11",
			fill: trafficAccent(color),
		})
		.children(
			Arr.map([3, 5.5, 8, 10.5], (height, index) =>
				h.rect.attrs({
					x: String(Num.multiply(index, 3.5)),
					y: String(Num.subtract(11, height)),
					width: "2",
					height: String(height),
					rx: "0.8",
					opacity: index < active ? "1" : "0.23",
				}),
			),
		)
}

export const ServiceMapEdgeLabel = <M>(h: Html.H<M>, link: DrawableEdge, label: XY) => {
	const { edge, rate } = link
	const sampled = edge.data?.hasSampling ?? false
	const errorRate = edge.data?.errorRate ?? 0
	const errors = formatErrorRate(errorRate)
	const rateLabel = rateText(rate, sampled)
	const total = formatNumber(edge.data?.callCount ?? 0)
	return h.span
		.key(`label-${edge.id}`)
		.class(
			"absolute pointer-events-auto cursor-default -translate-x-1/2 -translate-y-1/2 text-2xs font-medium text-secondary-foreground whitespace-nowrap tabular-nums",
		)
		.attrs({
			style: styleText({ left: `${label.x}px`, top: `${label.y}px` }),
			title: `${link.sourceLabel} → ${link.targetLabel}\n${rateLabel} calls/s${sampled ? " (estimated)" : ""}\n${total} traced calls · ${errors} errors`,
		})
		.children(
			h.span
				.class("flex items-center justify-center gap-1.5")
				.children(
					signal(h, link.relativeRate, link.sourceColor),
					h.span
						.class("font-mono tracking-tight")
						.children(rateLabel, h.span.class("text-muted-foreground").children("/s")),
				),
			errorRateLevel(errorRate) === "neutral"
				? null
				: h.span.class(`block text-center text-3xs ${errorRateClass(errorRate)}`).children(errors),
		)
}

/** The arrow stays visible for reduced motion and structural links remain dashed. */
export const ServiceMapEdge = <M>(
	h: Html.H<M>,
	link: DrawableEdge,
): ReadonlyArray<View.Content<M> | null> => {
	const { edge, source, target, path } = link
	const relation = edge.data?.relation !== undefined
	const dimmed = edge.data?.dimmed === true
	const stroke = "var(--muted-foreground)"
	const opacity = dimmed ? "0.18" : "0.82"
	return [
		h.path.class("react-flow__edge-path").attrs({
			d: path,
			"stroke-linecap": relation ? "round" : "butt",
			"stroke-dasharray": relation ? "4 5" : undefined,
			"stroke-opacity": dimmed ? "0.15" : relation ? "0.55" : "0.58",
			style: styleText({ stroke, strokeWidth: "1.25" }),
		}),
		relation
			? null
			: h.path.attrs({
					d: arrowPath(arrowBase(target)),
					fill: arrowColor,
					opacity,
				}),
		relation || dimmed
			? null
			: h.circle.attrs({
					cx: String(Num.sum(source.x, 3)),
					cy: String(source.y),
					r: "6.5",
					fill: link.sourceColor,
					opacity: "0.19",
				}),
		relation
			? null
			: h.circle.attrs({
					cx: String(Num.sum(source.x, 3)),
					cy: String(source.y),
					r: "3",
					fill: `color-mix(in oklab, ${link.sourceColor} 22%, var(--card))`,
					stroke: trafficAccent(link.sourceColor),
					"stroke-width": "1.6",
					opacity: dimmed ? "0.18" : "1",
				}),
	]
}
