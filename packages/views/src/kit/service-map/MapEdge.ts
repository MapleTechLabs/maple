import { Number as Num, Array as Arr } from "effect"
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { errorRateClass, errorRateLevel } from "@maple/ui/lib/error-rate"
import { formatErrorRate, formatNumber } from "@maple/ui/lib/format"
import type { XY } from "../../service-map/xyflow/geometry"
import type { DrawableEdge } from "../../service-map/map/layers"
import { arrowBase, arrowPath, arrowColor, trafficAccent } from "../../service-map/map/edge"
import { rateText } from "../../service-map/map/node-card"
import { Icon } from "../Icon"
import { TextLink } from "../TextLink"
import { tooltipTrigger } from "../TooltipTrigger"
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

export const wiringStatus = {
	confirmed: "Confirmed call",
	declaredOnly: "Declared only",
	observedOnly: "Observed only",
	unverified: "Unverified",
} as const

const bindingLabel = <M>(h: Html.H<M>, link: DrawableEdge) => {
	const wiring = link.edge.data?.wiring
	if (!wiring || !link.showWiring) return null
	const { status, declaration } = wiring
	const pair = `${link.sourceLabel} → ${link.targetLabel}`
	if (!declaration)
		return status === "declaredOnly"
			? null
			: h.span.class("block text-center text-3xs text-muted-foreground").children(wiringStatus[status])
	const confirmed = status === "confirmed"
	return TextLink(h, {
		href: declaration.href,
		tone: "muted",
		size: "3xs",
		className: "nopan nodrag max-w-[88px] leading-4",
	})
		.attrs({
			"aria-label": `${wiringStatus[status]} · ${pair} · Declared binding ${declaration.binding} · View deployment ${declaration.deployment}, ${declaration.outcome}`,
			...tooltipTrigger("View deployment", {
				title: pair,
				icon: "ConnectionIcon",
				rows: [
					{
						label: "Service pair",
						value: wiringStatus[status],
						tone: confirmed ? "ok" : "neutral",
					},
					{ label: "Declared binding", value: declaration.binding },
					{ label: "Snapshot", value: declaration.deployment },
					{
						label: "Outcome",
						value: declaration.outcome === "failed" ? "Failed" : "Succeeded",
						tone: declaration.outcome === "failed" ? "crit" : "ok",
					},
				],
				footer: "View deployment",
			}),
		})
		.on("click", () => undefined)
		.children(
			Icon(h, "LinkIcon", {
				size: 11,
				className: "shrink-0",
				style: { position: "static" },
			}),
			h.span.class("truncate font-mono").children(declaration.binding),
		)
}

export const ServiceMapEdgeLabel = <M>(h: Html.H<M>, link: DrawableEdge, label: XY) => {
	const { edge, rate } = link
	const sampled = edge.data?.hasSampling ?? false
	const errorRate = edge.data?.errorRate ?? 0
	const errors = formatErrorRate(errorRate)
	const rateLabel = rateText(rate, sampled)
	const total = formatNumber(edge.data?.callCount ?? 0)
	const wiring = edge.data?.wiring
	const idle = wiring?.status === "declaredOnly"
	const title = `${link.sourceLabel} → ${link.targetLabel}\n${rateLabel} calls/s${sampled ? " (estimated)" : ""}\n${total} traced calls · ${errors} errors`
	return h.span
		.key(`label-${edge.id}`)
		.class(
			`absolute flex ${link.inline ? "gap-1" : "flex-col"} items-center pointer-events-auto cursor-default -translate-x-1/2 -translate-y-1/2 text-2xs font-medium text-secondary-foreground whitespace-nowrap tabular-nums`,
		)
		.attrs({
			style: styleText({ left: `${label.x}px`, top: `${label.y}px` }),
			title: wiring ? undefined : title,
			...(wiring && !idle ? tooltipTrigger(`${title}\n${wiringStatus[wiring.status]}`) : undefined),
		})
		.children(
			idle
				? h.span.class("text-muted-foreground").children("Declared only")
				: h.span.class("flex items-center justify-center gap-1.5").children(
						wiring?.status === "confirmed" && link.showWiring
							? Icon(h, "CircleCheckIcon", {
									size: 11,
									className: "shrink-0 text-success",
									style: { position: "static" },
								})
							: null,
						link.inline ? null : signal(h, link.relativeRate, link.sourceColor),
						h.span
							.class("font-mono tracking-tight")
							.children(rateLabel, h.span.class("text-muted-foreground").children("/s")),
					),
			idle || errorRateLevel(errorRate) === "neutral"
				? null
				: h.span.class(`block text-center text-3xs ${errorRateClass(errorRate)}`).children(errors),
			bindingLabel(h, link),
		)
}

/** The arrow stays visible for reduced motion and structural links remain dashed. */
export const ServiceMapEdge = <M>(
	h: Html.H<M>,
	link: DrawableEdge,
): ReadonlyArray<View.Content<M> | null> => {
	const { edge, source, target, path } = link
	const relation = edge.data?.relation !== undefined
	const idle = edge.data?.wiring?.status === "declaredOnly"
	const dimmed = edge.data?.dimmed === true
	const stroke = "var(--muted-foreground)"
	const opacity = dimmed ? "0.18" : "0.82"
	return [
		h.path.class("react-flow__edge-path").attrs({
			d: path,
			"stroke-linecap": relation ? "round" : "butt",
			"stroke-dasharray": idle ? "7 5" : relation ? "4 5" : undefined,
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
		relation || idle || dimmed
			? null
			: h.circle.attrs({
					cx: String(Num.sum(source.x, 3)),
					cy: String(source.y),
					r: "6.5",
					fill: link.sourceColor,
					opacity: "0.19",
				}),
		relation || idle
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
