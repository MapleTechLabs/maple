import { cn } from "@maple/ui/lib/utils"
import type { Attribute, Html, HtmlBuilder } from "foldkit/html"
import { stripClass, type StripKind } from "./rule.helpers"
export { stripClass, type StripKind } from "./rule.helpers"

// Hairline rules: a `strip` (a band inside a panel or list, ruled off from its neighbours), a
// `dividedList` (a bordered box with a rule between its items) and a `fillRule`.

type Children = ReadonlyArray<Html | string>

/** A strip as a `div`. */
export const strip = <M>(
	h: HtmlBuilder<M>,
	options: Readonly<{ kind: StripKind; className?: string; attributes?: ReadonlyArray<Attribute<M>> }>,
	children: Children,
): Html =>
	h.div([h.Class(stripClass(options.kind, options.className)), ...(options.attributes ?? [])], children)

/** A list with a rule between its items (`ul`, `ol`, `dl` or `div`), in a rounded border unless `bordered: false`. */
export const dividedList = <M>(
	h: HtmlBuilder<M>,
	options: Readonly<{
		as: "ul" | "ol" | "dl" | "div"
		bordered?: boolean | undefined
		/** Layout, or another rule colour; the rule defaults to `divide-border-subtle`. */
		className?: string | undefined
		attributes?: ReadonlyArray<Attribute<M>> | undefined
	}>,
	children: Children,
): Html => {
	const attributes = [
		...(options.attributes ?? []),
		h.Class(
			cn(
				"divide-y divide-border-subtle",
				(options.bordered ?? true) && "rounded-md border",
				options.className,
			),
		),
	]
	switch (options.as) {
		case "ul":
			return h.ul(attributes, children)
		case "ol":
			return h.ol(attributes, children)
		case "dl":
			return h.dl(attributes, children)
		case "div":
			return h.div(attributes, children)
	}
}

/** A decorative hairline that fills the rest of a row, after a label or a heading. */
export const fillRule = <M>(h: HtmlBuilder<M>): Html =>
	h.span([h.AriaHidden(true), h.Class("h-px grow bg-border")], [])
