import type { Attribute, Html, HtmlBuilder } from "foldkit/html"
import { borderedBoxClass, type BorderedBoxOptions } from "./bordered-box.helpers"
export { borderedBoxClass, type BorderedBoxOptions } from "./bordered-box.helpers"

/** A rounded bordered box around a list, table or band, without a panel's header or padding. */
export const borderedBox = <M>(
	h: HtmlBuilder<M>,
	options: BorderedBoxOptions & {
		readonly as?: "div" | "section"
		readonly attributes?: ReadonlyArray<Attribute<M>>
	},
	children: ReadonlyArray<Html | string>,
): Html => {
	const attributes = [...(options.attributes ?? []), h.Class(borderedBoxClass(options))]
	return options.as === "section" ? h.section(attributes, children) : h.div(attributes, children)
}
