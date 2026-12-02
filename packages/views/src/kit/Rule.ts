// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "@effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { stripClass, type StripKind } from "../ui/rule.helpers"

// Hairline rules (Effect UI), as `../ui/rule`.

export type { StripKind } from "../ui/rule.helpers"

/** A band inside a panel or list, ruled off from its neighbours, as a `div`. The caller adds the children. */
export const Strip = <M>(
	h: Html.H<M>,
	options: Readonly<{ kind: StripKind; className?: string | undefined }>,
) => h.div.class(stripClass(options.kind, options.className))

export type DividedListOptions = Readonly<{
	as: "ul" | "ol" | "dl" | "div"
	bordered?: boolean | undefined
	/** Layout, or another rule colour; the rule defaults to `divide-border-subtle`. */
	className?: string | undefined
}>

const listElement = <M>(h: Html.H<M>, as: DividedListOptions["as"]) => {
	switch (as) {
		case "ul":
			return h.ul
		case "ol":
			return h.ol
		case "dl":
			return h.dl
		case "div":
			return h.div
	}
}

/** A list with a rule between its items, in a rounded border unless `bordered: false`. The caller adds the items. */
export const DividedList = <M>(h: Html.H<M>, options: DividedListOptions) =>
	listElement(h, options.as).class(
		cn(
			"divide-y divide-border-subtle",
			(options.bordered ?? true) && "rounded-md border",
			options.className,
		),
	)

/** A decorative hairline that fills the rest of a row, after a label or a heading (`../ui/rule`'s `fillRule`). */
export const FillRule = <M>(h: Html.H<M>) =>
	h.span.attrs({ "aria-hidden": "true", class: "h-px grow bg-border" })
