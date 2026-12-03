// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import "./dotmatrix-loader.css"
import { cn } from "@maple/ui/lib/utils"
import { Array as Arr } from "effect"
import type { Html } from "@effect/ui/html"
import { styleText } from "@maple/views/kit/style-text"

// A 3×3 matrix of 4 px square dots breathing out from its centre. Each dot carries the animation
// class and the reduced-motion resting opacity inline: the animation wins, and the media query
// that turns it off leaves the resting frame.

const DOT_SIZE = 4
const GAP = 1
const SPAN = DOT_SIZE * 3 + GAP * 2
const OPACITY_BASE = 0.2
const SPEED_SCALE = 1600 / 1230

/** The loader's opacity curve with only the base lifted (mid 0.34 and peak 0.94 kept). */
const remap = (opacity: number): number => {
	const lerp = (from: number, to: number, start: number, end: number) =>
		from + (to - from) * Math.min(1, Math.max(0, (opacity - start) / (end - start)))
	if (opacity <= 0.08) return lerp(0, OPACITY_BASE, 0, 0.08)
	if (opacity <= 0.34) return lerp(OPACITY_BASE, 0.34, 0.08, 0.34)
	if (opacity <= 0.94) return lerp(0.34, 0.94, 0.34, 0.94)
	return lerp(0.94, 1, 0.94, 1)
}

const dot = <M>(h: Html.H<M>, index: number) => {
	const row = Math.floor(index / 3)
	const col = index % 3
	const dx = col - 1
	const dy = row - 1
	const manhattan = Math.abs(dx) + Math.abs(dy)
	const ring = Math.max(0, Math.min(2, manhattan))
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
				"--dmx-x": `${dx * (DOT_SIZE + GAP)}px`,
				"--dmx-y": `${dy * (DOT_SIZE + GAP)}px`,
				"--dmx-angle": String(Math.atan2(dy, dx)),
				"--dmx-radius": String(Math.hypot(dx, dy) / Math.SQRT2),
				"--dmx-manhattan": String(manhattan),
				"--dmx-center-ripple-ring": String(ring),
				opacity: String(remap(0.06 + (1 - ring / 2) * 0.82)),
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
	return h.span
		.class(cn("inline-flex shrink-0 items-center justify-center", options.className))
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
