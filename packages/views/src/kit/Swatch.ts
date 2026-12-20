import type { Html } from "effect/ui/html"
import { styleText } from "./style-text"
import { cn } from "@maple/ui/lib/utils"
// `Swatch` (Effect UI): a small colour key beside a legend, tooltip or table label, as `../ui/swatch`.

/** The swatch's classes, for a kit port drawing the same element. */
const swatchClass = (
	options: {
		readonly dashed?: boolean | undefined
		readonly round?: boolean | undefined
		readonly className?: string | undefined
	} = {},
): string =>
	cn(
		"size-2 shrink-0",
		options.round === true ? "rounded-full" : "rounded-xs",
		options.dashed === true && "border border-dashed",
		options.className,
	)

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
