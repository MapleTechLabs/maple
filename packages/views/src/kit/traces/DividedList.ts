// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "@effect/ui/html"
import { cn } from "@maple/ui/lib/utils"

// `DividedList` (Effect UI): a list whose rows are split by hairlines, as `../../ui/rule`'s
// `dividedList`. The builder comes back for the rows. Kept with the trace views, its first user.

export type DividedListOptions = Readonly<{
	as: "ul" | "ol" | "dl" | "div"
	bordered?: boolean | undefined
	/** Layout, or another rule colour; the rule defaults to `divide-border-subtle`. */
	className?: string | undefined
}>

const element = <M>(h: Html.H<M>, as: DividedListOptions["as"]) => {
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

export const DividedList = <M>(h: Html.H<M>, options: DividedListOptions) =>
	element(h, options.as).class(
		cn(
			"divide-y divide-border-subtle",
			(options.bordered ?? true) && "rounded-md border",
			options.className,
		),
	)
