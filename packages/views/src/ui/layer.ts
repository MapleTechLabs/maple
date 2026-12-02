import type { Attribute, Html, HtmlBuilder } from "foldkit/html"
import { layerClass } from "./layer.helpers"
export { layerClass } from "./layer.helpers"

/** A layer stretched over its positioned parent that lets the pointer through (a vignette, a backdrop
 * canvas, a chart overlay); `clip` cuts what overflows it. */
export const layer = <M>(
	h: HtmlBuilder<M>,
	options: {
		readonly clip?: boolean
		readonly className?: string
		readonly attributes?: ReadonlyArray<Attribute<M>>
	},
	children: ReadonlyArray<Html | string>,
): Html => h.div([h.Class(layerClass(options)), ...(options.attributes ?? [])], children)
