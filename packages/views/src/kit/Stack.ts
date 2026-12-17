// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "effect/ui/html"
import { hstackClass, vstackClass, type StackBaseOptions } from "./stack.helpers"

// `HStack` and `VStack` (Effect UI): the flex row and column of `../ui/stack`, same classes.
// They return the element's builder: the caller adds attributes, handlers and children.

export type StackOptions = StackBaseOptions

const element = <M>(h: Html.H<M>, as: NonNullable<StackOptions["as"]>) => {
	switch (as) {
		case "div":
			return h.div
		case "span":
			return h.span
		case "section":
			return h.section
		case "header":
			return h.header
		case "footer":
			return h.footer
		case "ul":
			return h.ul
		case "li":
			return h.li
		case "nav":
			return h.nav
	}
}

/** A flex row, items centred unless `align` says otherwise. */
export function HStack<M, A extends NonNullable<StackOptions["as"]>>(
	h: Html.H<M>,
	options: StackOptions & { as: A },
): Html.H<M>[A]
export function HStack<M>(h: Html.H<M>, options?: StackOptions & { as?: "div" | undefined }): Html.H<M>["div"]
export function HStack<M>(h: Html.H<M>, options?: StackOptions): ReturnType<typeof element<M>>
export function HStack<M>(h: Html.H<M>, options: StackOptions = {}) {
	return element(h, options.as ?? "div").class(hstackClass(options))
}

/** A flex column. */
export const VStack = <M>(h: Html.H<M>, options: StackOptions = {}) =>
	element(h, options.as ?? "div").class(vstackClass(options))
