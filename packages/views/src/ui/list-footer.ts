import { cn } from "@maple/ui/lib/utils"
import {
	listFooterCenterStyles,
	loadingMoreRowSpinnerStyles,
	loadingMoreRowStyles,
	listFooterStartStyles,
	listFooterStyles,
} from "./list-footer.styles"
import type { Html, HtmlBuilder } from "foldkit/html"
import { button } from "./button"
import { spinner } from "./spinner"
import { String as Str } from "effect"

// A list's footer: the count, a load-more button and the loading-more row. The count is
// formatted en-US, the app's locale.

export type ListFooterOptions<M> = Readonly<{
	shown?: number
	total?: number
	noun?: string
	singular?: string
	hasMore?: boolean
	isLoading?: boolean
	isFailed?: boolean
	isCapped?: boolean
	onLoadMore?: M
	align?: "start" | "center"
	className?: string
	/** After the count and the button, in the same row. */
	children?: ReadonlyArray<Html>
}>

const count = (value: number) => value.toLocaleString("en-US")

/** The count line, or `null` without a count or noun. */
export const countText = (
	options: Pick<
		ListFooterOptions<unknown>,
		"shown" | "total" | "noun" | "singular" | "isCapped" | "hasMore"
	>,
): string | null => {
	const { shown, total, noun } = options
	if (shown === undefined || noun === undefined || noun === "") return null
	const one =
		options.singular ??
		(/[^s]s$/.test(noun) && !Str.endsWith("ies")(noun) ? Str.slice(0, -1)(noun) : noun)
	const nounFor = (n: number) => (n === 1 ? one : noun)
	// An unbounded total (Infinity) says "more", never "∞".
	if (total !== undefined && total > shown && !Number.isFinite(total))
		return `Showing ${count(shown)} ${nounFor(shown)}, more available`
	if (total !== undefined && total > shown)
		return `Showing ${count(shown)} of ${count(total)} ${nounFor(total)}`
	if (options.isCapped === true)
		return `Showing first ${count(shown)} ${nounFor(shown)}, narrow the filters to see more`
	if (options.hasMore === true) return `Showing ${count(shown)} ${nounFor(shown)}, more available`
	return `${count(shown)} ${nounFor(shown)}`
}

/** The footer under a paged list: how much is shown, and the button for more. */
export const listFooter = <M>(h: HtmlBuilder<M>, options: ListFooterOptions<M>): Html | null => {
	const text = countText(options)
	const canLoad =
		options.onLoadMore !== undefined && (options.hasMore === true || options.isFailed === true)
	const children = options.children ?? []
	if (text === null && !canLoad && children.length === 0) return null
	return h.div(
		[
			h.Class(
				cn(
					listFooterStyles,
					(options.align ?? "center") === "center" ? listFooterCenterStyles : listFooterStartStyles,
					options.className,
				),
			),
			h.DataAttribute("slot", "list-footer"),
		],
		[
			...(text === null ? [] : [h.span([], [text])]),
			...(canLoad && options.onLoadMore !== undefined
				? [
						button(
							h,
							{
								variant: "outline",
								size: "sm",
								isLoading: options.isLoading ?? false,
								attributes: [h.OnClick(options.onLoadMore)],
							},
							[options.isFailed === true ? "Try again" : "Load more"],
						),
					]
				: []),
			...children,
		],
	)
}

/** The in-table "Loading more…" row of an infinite list. */
export const loadingMoreRow = <M>(h: HtmlBuilder<M>, label = "Loading more…"): Html =>
	h.div([h.Class(loadingMoreRowStyles), h.Role("status")], [spinner(h, loadingMoreRowSpinnerStyles), label])
