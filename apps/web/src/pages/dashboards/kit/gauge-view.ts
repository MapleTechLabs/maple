// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The gauge dial (Effect UI). */
import type { Html } from "effect/ui/html"
import { styleText } from "@maple/views/kit/style-text"
import { Array as Arr } from "effect"
import {
	GAUGE_CENTER,
	type GaugeOptions,
	gaugeGeometry,
	LABEL_FONT_SIZE,
	polar,
	R_TICK_INNER,
	R_TICK_OUTER,
	VALUE_Y,
} from "./gauge"

const centered = { "text-anchor": "middle", "dominant-baseline": "central" } as const

/**
 * The filled segments, the rim, ticks, labels and the value. Effect UI's SVG tags have no
 * `feGaussianBlur`, so the glow layer blurs with CSS `blur(3px)`: the same Gaussian as the Foldkit
 * dial's `stdDeviation="3"` filter.
 */
export const gaugeDial = <M>(h: Html.H<M>, glowId: string, value: unknown, options: GaugeOptions) => {
	const g = gaugeGeometry(value, options)
	const { x: cx, y: cy, holeRadius } = GAUGE_CENTER
	return h.svg
		.class("h-full w-full")
		.attrs({
			viewBox: `${g.box.x} ${g.box.y} ${g.box.width} ${g.box.height}`,
			preserveAspectRatio: "xMidYMid meet",
			role: "img",
			"aria-label": `Gauge: ${g.formattedValue}`,
		})
		.children(
			h.defs.children(
				h.radialGradient
					.attrs({ id: `hole-${glowId}`, cx: "0.5", cy: "0.46", r: "0.6" })
					.children(
						h.stop.attrs({ offset: "0%", "stop-color": "var(--muted)", "stop-opacity": "0.55" }),
						h.stop.attrs({ offset: "100%", "stop-color": "var(--muted)", "stop-opacity": "0" }),
					),
			),
			h.circle.attrs({
				cx: String(cx),
				cy: String(cy),
				r: String(holeRadius),
				fill: `url(#hole-${glowId})`,
			}),
			h.g
				.attrs({ opacity: "0.7" })
				.attr("style", styleText({ filter: "blur(3px)" }))
				.children(
					Arr.flatMap(g.segments, (segment) =>
						segment.filled
							? [h.polygon.attrs({ points: segment.points, fill: segment.color })]
							: [],
					),
				),
			Arr.map(g.segments, (segment) =>
				h.polygon.attrs({
					points: segment.points,
					fill: segment.filled ? segment.color : "var(--muted-foreground)",
					"fill-opacity": segment.filled ? "1" : "0.22",
				}),
			),
			Arr.map(g.rim, (segment) =>
				h.line.attrs({
					x1: String(segment.a.x),
					y1: String(segment.a.y),
					x2: String(segment.b.x),
					y2: String(segment.b.y),
					stroke: segment.color,
					"stroke-width": "1.7",
					"stroke-linecap": "round",
				}),
			),
			Arr.map(g.ticks, (tick) => {
				const inner = polar(R_TICK_INNER, tick.angle)
				const outer = polar(R_TICK_OUTER, tick.angle)
				return h.line.attrs({
					x1: String(inner.x),
					y1: String(inner.y),
					x2: String(outer.x),
					y2: String(outer.y),
					stroke: "var(--muted-foreground)",
					"stroke-opacity": "0.55",
					"stroke-width": "1.4",
					"stroke-linecap": "round",
				})
			}),
			Arr.map(g.labels, (label) =>
				h.svgText
					.class("fill-muted-foreground")
					.attr(
						"style",
						styleText({ fontSize: `${LABEL_FONT_SIZE}px`, fontVariantNumeric: "tabular-nums" }),
					)
					.attrs({ x: String(label.x), y: String(label.y), ...centered })
					.children(label.text),
			),
			h.svgText
				.class("fill-foreground")
				.attr(
					"style",
					styleText({
						fontSize: `${g.valueFontSize}px`,
						fontWeight: "600",
						letterSpacing: "var(--tracking-figure)",
						fontVariantNumeric: "tabular-nums",
					}),
				)
				.attrs({ x: String(cx), y: String(VALUE_Y), ...centered })
				.children(g.formattedValue),
		)
}
