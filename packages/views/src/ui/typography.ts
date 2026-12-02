import type { Attribute, ChildAttribute, Html, HtmlBuilder } from "foldkit/html"
import { typographyClass, type TypographyBaseOptions } from "./typography.helpers"
export {
	typographyClass,
	type TypographyHoverTone,
	type TypographyWeight,
	type TypographyTone,
	type TypographySize,
	type TypographyBaseOptions,
} from "./typography.helpers"

export type TypographyOptions<M> = TypographyBaseOptions &
	Readonly<{
		attributes?: ReadonlyArray<Attribute<M> | ChildAttribute> | undefined
	}>

export const typography = <M>(
	h: HtmlBuilder<M>,
	options: TypographyOptions<M>,
	children: ReadonlyArray<Html | string>,
): Html => {
	const attributes = [h.Class(typographyClass(options)), ...(options.attributes ?? [])]
	switch (options.as ?? "span") {
		case "span":
			return h.span(attributes, children)
		case "p":
			return h.p(attributes, children)
		case "div":
			return h.div(attributes, children)
	}
}
