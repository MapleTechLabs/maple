// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "@effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { Array as Arr } from "effect"
import { type MiniBarsOptions, miniBarsLayout, miniBarsRatio } from "../ui/mini-bars.helpers"
import { miniBarsStyles } from "../ui/mini-bars.styles"

// `MiniBars` (Effect UI): a static bar sparkline in one `<svg>`, drawn as `../ui/mini-bars` draws it.

export { type MiniBarsOptions, miniBarsLayout, miniBarsRatio } from "../ui/mini-bars.helpers"

const finite = (value: number): number => (Number.isFinite(value) && value > 0 ? value : 0)

const Bar = <M>(
	h: Html.H<M>,
	x: number,
	y: number,
	width: number,
	height: number,
	fill: string,
	opacity: number,
) =>
	h.rect.attrs({
		x: String(x),
		y: String(y),
		width: String(width),
		height: String(height),
		fill,
		opacity: String(opacity),
	})

/**
 * The sparkline: one `rect` per bucket, oldest first. A `label` names it (`role="img"`), but the
 * original's SVG `<title>` child is not drawn: Effect UI's SVG vocabulary has no `title` element.
 */
export const MiniBars = <M>(h: Html.H<M>, options: MiniBarsOptions) => {
	const { values, label } = options
	const color = options.color ?? "currentColor"
	const floor = options.floor ?? 0
	const minHeight = options.minHeight ?? 5
	const count = values.length
	const max = options.max ?? (count > 0 ? Math.max(...Arr.map(values, finite)) : 0)
	const { barWidth, gap } = miniBarsLayout(count, options.gap ?? 2)
	const tail = options.tail
	const tailStart = tail === undefined ? 0 : count - Math.max(1, Math.round(count * tail))
	const bars = Arr.flatMap(values, (raw, index) => {
		const value = finite(raw)
		const x = index * (barWidth + gap)
		const dim = index < tailStart
		if (value === 0) {
			if (floor <= 0) return []
			const opacity = options.floorColor ? 1 : dim ? 0.2 : 0.3
			return [Bar(h, x, 100 - floor, barWidth, floor, options.floorColor ?? color, opacity)]
		}
		const ratio = miniBarsRatio(value, max)
		const height = Math.max(ratio * 100, minHeight)
		const opacity = (options.opacityRamp === true ? 0.3 + ratio * 0.7 : 1) * (dim ? 0.5 : 1)
		return [Bar(h, x, 100 - height, barWidth, height, color, opacity)]
	})
	return h.svg
		.attrs({
			viewBox: "0 0 100 100",
			preserveAspectRatio: "none",
			class: cn(miniBarsStyles, options.className),
			role: label ? "img" : undefined,
			"aria-label": label ? label : undefined,
			"aria-hidden": label ? undefined : "true",
			"data-slot": "mini-bars",
		})
		.children(bars)
}
