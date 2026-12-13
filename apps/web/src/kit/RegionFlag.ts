// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { PI, cos, sin } from "@maple/math"
import type { Html } from "effect/ui/html"
import type { MapleRegion } from "@maple/domain/organization-regions"
import { cn } from "@maple/ui/lib/utils"
import { Number as Num, Array as Arr } from "effect"

// Each region's flag on one 3:2 box (Effect UI), as onboarding's `region-flag`.

const W = 60
const H = 40

const REGION_FLAG_COLORS = {
	us: { primary: "#B22234", secondary: "#3C3B6E", white: "#FFFFFF" },
	eu: { primary: "#003399", secondary: "#FFCC00" },
} as const

/** The flags' outline, drawn white at 14% so it shows on dark surfaces. */
const OUTLINE = REGION_FLAG_COLORS.us.white

const US_STRIPE = Num.divideUnsafe(H, 13)
const US_CANTON_W = Num.multiply(W, 0.4)
const US_CANTON_H = Num.multiply(US_STRIPE, 7)
const US_STARS = Arr.flatMap(
	Arr.makeBy(9, (row) => row),
	(row) =>
		Arr.makeBy(Num.remainder(row, 2) === 0 ? 6 : 5, (col) => ({
			cx: Num.sum(
				Num.multiply(Num.remainder(row, 2) === 0 ? 2 : 4, Num.divideUnsafe(US_CANTON_W, 24)),
				Num.multiply(Num.multiply(col, 4), Num.divideUnsafe(US_CANTON_W, 24)),
			),
			cy: Num.multiply(Num.increment(row), Num.divideUnsafe(US_CANTON_H, 10)),
		})),
)

const EU_OUTER = Num.divideUnsafe(H, 18)
const EU_STAR_POINTS = Arr.join(
	Arr.makeBy(10, (i) => {
		const angle = Num.sum(Num.divideUnsafe(-PI, 2), Num.divideUnsafe(Num.multiply(i, PI), 5))
		const radius = Num.remainder(i, 2) === 0 ? EU_OUTER : Num.multiply(EU_OUTER, 0.382)
		return `${Num.multiply(radius, cos(angle)).toFixed(3)},${Num.multiply(radius, sin(angle)).toFixed(3)}`
	}),
	" ",
)
const EU_STARS = Arr.makeBy(12, (i) => {
	const angle = Num.divideUnsafe(Num.multiply(i, PI), 6)
	return {
		x: Num.sum(Num.divideUnsafe(W, 2), Num.multiply(Num.divideUnsafe(H, 3), sin(angle))),
		y: Num.subtract(Num.divideUnsafe(H, 2), Num.multiply(Num.divideUnsafe(H, 3), cos(angle))),
	}
})

const usFlag = <M>(h: Html.H<M>) => {
	const { primary, secondary, white } = REGION_FLAG_COLORS.us
	return [
		h.rect.attrs({ width: String(W), height: String(H), fill: white }),
		...Arr.makeBy(7, (i) =>
			h.rect.attrs({
				y: String(Num.multiply(Num.multiply(i, 2), US_STRIPE)),
				width: String(W),
				height: String(US_STRIPE),
				fill: primary,
			}),
		),
		h.rect.attrs({ width: String(US_CANTON_W), height: String(US_CANTON_H), fill: secondary }),
		...Arr.map(US_STARS, (star) =>
			h.circle.attrs({ cx: String(star.cx), cy: String(star.cy), r: "0.55", fill: white }),
		),
	]
}

const euFlag = <M>(h: Html.H<M>) => {
	const { primary, secondary } = REGION_FLAG_COLORS.eu
	return [
		h.rect.attrs({ width: String(W), height: String(H), fill: primary }),
		...Arr.map(EU_STARS, (star) =>
			h.polygon.attrs({
				points: EU_STAR_POINTS,
				transform: `translate(${star.x} ${star.y})`,
				fill: secondary,
			}),
		),
	]
}

/** The region's flag, rounded and outlined so it sits on dark surfaces. */
export const RegionFlag = <M>(h: Html.H<M>, region: MapleRegion, className?: string) => {
	const clipId = `region-flag-${region}`
	return h.svg
		.attrs({
			viewBox: `0 0 ${W} ${H}`,
			role: "img",
			"aria-label": region === "eu" ? "Flag of the European Union" : "Flag of the United States",
			class: cn("h-8 w-12 shrink-0", className),
		})
		.children(
			h.defs.children(
				h.clipPath
					.attr("id", clipId)
					.children(h.rect.attrs({ width: String(W), height: String(H), rx: "4" })),
			),
			h.g.attr("clip-path", `url(#${clipId})`).children(region === "eu" ? euFlag(h) : usFlag(h)),
			h.rect.attrs({
				x: "0.5",
				y: "0.5",
				width: String(Num.decrement(W)),
				height: String(Num.decrement(H)),
				rx: "3.5",
				fill: "none",
				stroke: OUTLINE,
				"stroke-opacity": "0.14",
			}),
		)
}
