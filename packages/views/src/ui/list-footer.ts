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
import { countText } from "./list-footer.helpers"
export { countText } from "./list-footer.helpers"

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
