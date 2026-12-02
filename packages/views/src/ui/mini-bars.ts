import { cn } from "@maple/ui/lib/utils"
import { miniBarsStyles } from "./mini-bars.styles"
import type { Html, HtmlBuilder } from "foldkit/html"
import { Array as Arr } from "effect"
import { miniBarsRatio, miniBarsLayout, type MiniBarsOptions } from "./mini-bars.helpers"
export { miniBarsRatio, miniBarsLayout, type MiniBarsOptions } from "./mini-bars.helpers"

// A static bar sparkline in one <svg>.

const finite = (value: number): number => (Number.isFinite(value) && value > 0 ? value : 0)

const bar = <M>(
	h: HtmlBuilder<M>,
	x: number,
	y: number,
	width: number,
	height: number,
	fill: string,
	opacity: number,
) =>
	h.rect([
		h.Attribute("x", String(x)),
		h.Attribute("y", String(y)),
		h.Attribute("width", String(width)),
		h.Attribute("height", String(height)),
		h.Attribute("fill", fill),
		h.Attribute("opacity", String(opacity)),
	])

export const miniBars = <M>(h: HtmlBuilder<M>, options: MiniBarsOptions): Html => {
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
			return [bar(h, x, 100 - floor, barWidth, floor, options.floorColor ?? color, opacity)]
		}
		const ratio = miniBarsRatio(value, max)
		const height = Math.max(ratio * 100, minHeight)
		const opacity = (options.opacityRamp === true ? 0.3 + ratio * 0.7 : 1) * (dim ? 0.5 : 1)
		return [bar(h, x, 100 - height, barWidth, height, color, opacity)]
	})
	return h.svg(
		[
			h.Attribute("viewBox", "0 0 100 100"),
			h.Attribute("preserveAspectRatio", "none"),
			h.Attribute("class", cn(miniBarsStyles, options.className)),
			...(label
				? [h.Attribute("role", "img"), h.Attribute("aria-label", label)]
				: [h.Attribute("aria-hidden", "true")]),
			h.Attribute("data-slot", "mini-bars"),
		],
		[...(label ? [h.title([], [label])] : []), ...bars],
	)
}
