// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { errorRateClass } from "@maple/ui/lib/error-rate"
import { formatErrorRate, formatNumber } from "@maple/ui/lib/format"
import { String as Str } from "effect"
import type { ServiceEdgeData } from "../../service-map/graph/service-map-utils"
import { edgeGeometry, edgeIntensity, endpointColor } from "../../service-map/map/edge"
import type { XY } from "../../service-map/xyflow/geometry"
import { HStack } from "../Stack"
import { styleText } from "../style-text"

// The service map's edges (Effect UI), as `service-map/map/edge`, which keeps their geometry:
// filter-free SVG tubes with a rate label.

const SAMPLED_TITLE = "Based on traced requests. Actual rate may be higher with sampling enabled"

const gradient = <M>(h: Html.H<M>, id: string, source: XY, target: XY, from: string, to: string) =>
	h.defs(
		h.linearGradient
			.attrs({
				gradientUnits: "userSpaceOnUse",
				id,
				x1: String(source.x),
				x2: String(target.x),
				y1: String(source.y),
				y2: String(target.y),
			})
			.children(
				h.stop.attrs({ offset: "0%", "stop-color": from }),
				h.stop.attrs({ offset: "100%", "stop-color": to }),
			),
	)

type Tube = Readonly<{ stroke: string; width: string; opacity: string; isRound?: boolean }>

const tubePath = <M>(h: Html.H<M>, d: string, tube: Tube) =>
	h.path.attrs({
		d,
		fill: "none",
		stroke: tube.stroke,
		"stroke-width": tube.width,
		"stroke-opacity": tube.opacity,
		"stroke-linecap": tube.isRound === true ? "round" : undefined,
	})

const edgeLabel = <M>(h: Html.H<M>, data: ServiceEdgeData | undefined, x: number, y: number) => {
	const callCount = data?.callCount ?? 0
	const hasSampling = data?.hasSampling ?? false
	const errorRate = data?.errorRate ?? 0
	const estimated = hasSampling
		? Math.round(
				(data?.estimatedCallsPerSecond ?? 0) *
					(callCount / Math.max(data?.callsPerSecond ?? 1, 0.001)),
			)
		: callCount
	return h.foreignObject
		.attrs({
			class: "overflow-visible pointer-events-none",
			height: "24",
			width: "80",
			x: String(x - 40),
			y: String(y),
		})
		.children(
			HStack(h, { align: "center", justify: "center" })
				.attr("title", hasSampling ? SAMPLED_TITLE : undefined)
				.children(
					h.span
						.class(
							"rounded-sm bg-surface-float backdrop-blur-sm px-1.5 py-0.5 text-3xs font-medium text-muted-foreground border border-border-subtle whitespace-nowrap tabular-nums",
						)
						.children(
							hasSampling ? "~" : null,
							formatNumber(hasSampling ? estimated : callCount),
							errorRate > 0
								? h.span
										.class(errorRateClass(errorRate, { neutral: "" }))
										.children(" ", formatErrorRate(errorRate))
								: null,
						),
				),
		)
}

export type MapEdgeInput = Readonly<{
	id: string
	source: string
	target: string
	data: ServiceEdgeData | undefined
}>

/** The edge's `<g>` children; `index` keeps gradient ids unique. */
export const ServiceMapEdge = <M>(
	h: Html.H<M>,
	edge: MapEdgeInput,
	source: XY,
	target: XY,
	index: number,
): ReadonlyArray<View.Content<M>> => {
	const data = edge.data
	const geometry = edgeGeometry(edge, source, target)
	const targetColor = endpointColor(edge.target)
	const dimmed = data?.dimmed === true
	const i = dimmed ? 0 : edgeIntensity(data?.callsPerSecond ?? 0)
	const dim = dimmed ? 0.18 : 1
	const sw = geometry.strokeWidth
	const gradientId = Str.replace(/[^a-zA-Z0-9-_]/g, "_")(`grad-${edge.id}-${index}`)
	const stroke = `url(#${gradientId})`
	const defs = gradient(h, gradientId, source, target, geometry.sourceColor, targetColor)
	if (data?.relation !== undefined) {
		return [
			defs,
			h.path.class("react-flow__edge-path").attrs({
				d: geometry.path,
				fill: "none",
				stroke,
				"stroke-dasharray": "4 4",
				"stroke-linecap": "round",
				"stroke-opacity": String(0.55 * dim),
				"stroke-width": "1.5",
			}),
		]
	}
	return [
		defs,
		tubePath(h, geometry.path, {
			stroke,
			width: String(sw * 3 + 12),
			opacity: String((0.03 + i * 0.05) * dim),
			isRound: true,
		}),
		tubePath(h, geometry.path, {
			stroke,
			width: String(sw + 4),
			opacity: String((0.12 + i * 0.15) * dim),
		}),
		h.path.class("react-flow__edge-path").attrs({
			d: geometry.path,
			fill: "none",
			"stroke-opacity": String((0.5 + i * 0.2) * dim),
			"stroke-width": String(sw),
			style: styleText({ stroke: "var(--service-map-edge-core, var(--background))" }),
		}),
		tubePath(h, geometry.path, {
			stroke,
			width: String(Math.max(1, sw * 0.4)),
			opacity: String((0.15 + i * 0.25) * dim),
		}),
		...(dimmed
			? []
			: [edgeLabel(h, data, geometry.labelX, geometry.labelY + (target.y > source.y ? -16 : 4) - 12)]),
	]
}
