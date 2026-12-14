// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "effect/ui/html"
import { swatchClass } from "./swatch.helpers"
import { styleText } from "./style-text"

// `Swatch` (Effect UI): a small colour key beside a legend, tooltip or table label, as `../ui/swatch`.

export type SwatchOptions = Readonly<{
	color?: string | undefined
	/** An outline in `color` instead of a fill. */
	dashed?: boolean | undefined
	/** A dot, for a series that is a share, not a line. */
	round?: boolean | undefined
	ariaHidden?: boolean | undefined
	className?: string | undefined
}>

/** The swatch; without `color`, `className` colours it. */
export const Swatch = <M>(h: Html.H<M>, options: SwatchOptions = {}) =>
	h.span.attrs({
		"aria-hidden": options.ariaHidden === true ? "true" : undefined,
		class: swatchClass(options),
		style:
			options.color === undefined
				? undefined
				: styleText({
						"--series-color": options.color,
						[options.dashed === true ? "border-color" : "background-color"]:
							"var(--series-color)",
					}),
	})
