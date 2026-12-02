import type { Attribute, ChildAttribute, Html, HtmlBuilder } from "foldkit/html"
import { stackClass, type StackBaseOptions, type StackElement } from "./stack.helpers"
export {
	vstackClass,
	type StackGap,
	type StackJustify,
	type StackAlign,
	type StackBaseOptions,
	type StackElement,
	hstackClass,
} from "./stack.helpers"

export type StackOptions<M> = StackBaseOptions &
	Readonly<{
		attributes?: ReadonlyArray<Attribute<M> | ChildAttribute> | undefined
	}>

const element = <M>(
	h: HtmlBuilder<M>,
	as: StackElement,
	attributes: ReadonlyArray<Attribute<M> | ChildAttribute>,
	children: ReadonlyArray<Html | string>,
): Html => {
	switch (as) {
		case "div":
			return h.div(attributes, children)
		case "span":
			return h.span(attributes, children)
		case "section":
			return h.section(attributes, children)
		case "header":
			return h.header(attributes, children)
		case "footer":
			return h.footer(attributes, children)
		case "ul":
			return h.ul(attributes, children)
		case "li":
			return h.li(attributes, children)
		case "nav":
			return h.nav(attributes, children)
	}
}

/** A flex row, items centred unless `align` says otherwise. */
export const hstack = <M>(
	h: HtmlBuilder<M>,
	options: StackOptions<M>,
	children: ReadonlyArray<Html | string>,
): Html =>
	element(
		h,
		options.as ?? "div",
		[h.Class(stackClass("row", options)), ...(options.attributes ?? [])],
		children,
	)

/** A flex column. */
export const vstack = <M>(
	h: HtmlBuilder<M>,
	options: StackOptions<M>,
	children: ReadonlyArray<Html | string>,
): Html =>
	element(
		h,
		options.as ?? "div",
		[h.Class(stackClass("col", options)), ...(options.attributes ?? [])],
		children,
	)
