import { cn } from "@maple/ui/lib/utils"
import type { Attribute, ChildAttribute, Html, HtmlBuilder } from "foldkit/html"
import { type HeadingVariant, HEADING_VARIANT } from "./heading.helpers"
export { type HeadingVariant, HEADING_VARIANT } from "./heading.helpers"

export type HeadingOptions<M> = Readonly<{
	level: 1 | 2 | 3 | 4
	variant: HeadingVariant
	id?: string | undefined
	className?: string | undefined
	attributes?: ReadonlyArray<Attribute<M> | ChildAttribute> | undefined
}>

export const heading = <M>(
	h: HtmlBuilder<M>,
	options: HeadingOptions<M>,
	children: ReadonlyArray<Html | string>,
): Html => {
	const attributes = [
		h.Class(cn(HEADING_VARIANT[options.variant], options.className)),
		h.DataAttribute("slot", "heading"),
		...(options.id === undefined ? [] : [h.Id(options.id)]),
		...(options.attributes ?? []),
	]
	switch (options.level) {
		case 1:
			return h.h1(attributes, children)
		case 2:
			return h.h2(attributes, children)
		case 3:
			return h.h3(attributes, children)
		case 4:
			return h.h4(attributes, children)
	}
}
