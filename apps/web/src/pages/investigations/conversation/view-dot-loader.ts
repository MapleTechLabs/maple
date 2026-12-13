// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { HStack } from "@maple/views/kit/Stack"
import "./dotmatrix-loader.css"
import { cn } from "@maple/ui/lib/utils"
import { Number as Num, Array as Arr } from "effect"
import type { Html } from "effect/ui/html"
import { styleText } from "@maple/views/kit/style-text"

// A 3×3 matrix of 4 px square dots breathing out from its centre. Each dot carries the animation
// class and the reduced-motion resting opacity inline: the animation wins, and the media query
// that turns it off leaves the resting frame.

const DOT_SIZE = 4
const GAP = 1
const SPAN = Num.sum(Num.multiply(DOT_SIZE, 3), Num.multiply(GAP, 2))
const OPACITY_BASE = 0.2
const SPEED_SCALE = Num.divideUnsafe(1600, 1230)

/** The loader's opacity curve with only the base lifted (mid 0.34 and peak 0.94 kept). */
const remap = (opacity: number): number => {
	const lerp = (from: number, to: number, start: number, end: number) =>
		Num.sum(
			from,
			Num.multiply(
				Num.subtract(to, from),
				Num.ReducerMin.combine(
					1,
					Num.ReducerMax.combine(
						0,
						Num.divideUnsafe(Num.subtract(opacity, start), Num.subtract(end, start)),
					),
				),
			),
		)
	if (opacity <= 0.08) return lerp(0, OPACITY_BASE, 0, 0.08)
	if (opacity <= 0.34) return lerp(OPACITY_BASE, 0.34, 0.08, 0.34)
	if (opacity <= 0.94) return lerp(0.34, 0.94, 0.34, 0.94)
	return lerp(0.94, 1, 0.94, 1)
}

const dot = <M>(h: Html.H<M>, index: number) => {
	const row = Math.floor(Num.divideUnsafe(index, 3))
	const col = Num.remainder(index, 3)
	const dx = Num.decrement(col)
	const dy = Num.decrement(row)
	const manhattan = Num.sum(Math.abs(dx), Math.abs(dy))
	const ring = Num.ReducerMax.combine(0, Num.ReducerMin.combine(2, manhattan))
	return h.span
		.class("dmx-dot dmx-center-ripple-3")
		.attr("aria-hidden", "true")
		.attr(
			"style",
			styleText({
				width: `${DOT_SIZE}px`,
				height: `${DOT_SIZE}px`,
				"--dmx-distance": String(Math.hypot(dx, dy)),
				"--dmx-row": String(row),
				"--dmx-col": String(col),
				"--dmx-x": `${Num.multiply(dx, Num.sum(DOT_SIZE, GAP))}px`,
				"--dmx-y": `${Num.multiply(dy, Num.sum(DOT_SIZE, GAP))}px`,
				"--dmx-angle": String(Math.atan2(dy, dx)),
				"--dmx-radius": String(Num.divideUnsafe(Math.hypot(dx, dy), Math.SQRT2)),
				"--dmx-manhattan": String(manhattan),
				"--dmx-center-ripple-ring": String(ring),
				opacity: String(
					remap(Num.sum(0.06, Num.multiply(Num.subtract(1, Num.divideUnsafe(ring, 2)), 0.82))),
				),
				"--dmx-bloom-level": "0",
			}),
		)
}

export type DotLoaderOptions = Readonly<{
	/** Accessible name; omitted, the loader is hidden from assistive tech. */
	label?: string
	color?: string
	className?: string
}>

export const DotLoader = <M>(h: Html.H<M>, options: DotLoaderOptions = {}) => {
	const color = options.color ?? "currentColor"
	return HStack(h, {
		as: "span",
		inline: true,
		justify: "center",
		className: cn("shrink-0", options.className),
	})
		.attr("aria-hidden", options.label === undefined ? "true" : undefined)
		.children(
			h.div
				.class("dmx-root dmx-matrix-3 dmx-dot-shape-square")
				.attrs({ "aria-label": options.label ?? "Loading", "aria-live": "polite", role: "status" })
				.attr(
					"style",
					styleText({
						width: `${SPAN}px`,
						height: `${SPAN}px`,
						"--dmx-speed": String(SPEED_SCALE),
						"--dmx-dot-size": `${DOT_SIZE}px`,
						"--dmx-halo-level": "0",
						"--dmx-dot-fill": color,
						color,
						"--dmx-opacity-base": String(OPACITY_BASE),
					}),
				)
				.children(
					h.div
						.class("dmx-grid")
						.attr(
							"style",
							styleText({
								gap: `${GAP}px`,
								gridTemplateColumns: "repeat(3, minmax(0, 1fr))",
								gridTemplateRows: "repeat(3, minmax(0, 1fr))",
							}),
						)
						.children(Arr.map([0, 1, 2, 3, 4, 5, 6, 7, 8], (index) => dot(h, index))),
				),
		)
}
