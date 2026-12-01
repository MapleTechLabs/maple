// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "@effect/ui/html"
import { hstackClass, vstackClass, type StackOptions as FoldkitStackOptions } from "../ui/stack"

// `HStack` and `VStack` (Effect UI): the flex row and column of `../ui/stack`, same classes.
// They return the element's builder: the caller adds attributes, handlers and children.

export type StackOptions = Omit<FoldkitStackOptions<never>, "attributes">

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
export const HStack = <M>(h: Html.H<M>, options: StackOptions = {}) =>
	element(h, options.as ?? "div").class(hstackClass(options))

/** A flex column. */
export const VStack = <M>(h: Html.H<M>, options: StackOptions = {}) =>
	element(h, options.as ?? "div").class(vstackClass(options))
