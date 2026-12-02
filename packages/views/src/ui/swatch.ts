import type { Html, HtmlBuilder } from "foldkit/html"
import { swatchClass } from "./swatch.helpers"
export { swatchClass } from "./swatch.helpers"

/** A small square colour key beside a legend, tooltip or table label; `dashed` draws an outline in `color`
 * instead of a fill, `round` a dot for a series that is a share, not a line. Without `color`, `className`
 * colours it. */
export const swatch = <M>(
	h: HtmlBuilder<M>,
	options: {
		readonly color?: string | undefined
		readonly dashed?: boolean | undefined
		readonly round?: boolean | undefined
		readonly ariaHidden?: boolean | undefined
		readonly className?: string | undefined
	} = {},
): Html =>
	h.span([
		...(options.ariaHidden === true ? [h.AriaHidden(true)] : []),
		h.Class(swatchClass(options)),
		...(options.color === undefined
			? []
			: [
					h.Style(
						options.dashed === true
							? { "border-color": options.color }
							: { "background-color": options.color },
					),
				]),
	])
