import type { Html, HtmlBuilder } from "foldkit/html"
import { button } from "@maple/views/ui/button"
import { listFooter } from "@maple/views/ui/list-footer"
import { hstack } from "@maple/views/ui/stack"
import { pageRangeLabel } from "../../../native/kit/InfraCells"

const count = (value: number) => value.toLocaleString("en-US")

export const offsetPager = <M>(
	h: HtmlBuilder<M>,
	options: Readonly<{
		offset: number
		shown: number
		total: number
		pageSize: number
		noun: string
		onPage: (direction: 1 | -1) => M
	}>,
): Html => {
	const hasPrevious = options.offset > 0
	const hasNext = options.offset + options.shown < options.total
	if (!hasPrevious && !hasNext) return null
	const page = Math.floor(options.offset / options.pageSize) + 1
	const pages = Math.max(1, Math.ceil(options.total / options.pageSize))
	return listFooter(h, {
		align: "start",
		className: "px-0 py-1",
		children: [
			h.span([], [pageRangeLabel(options.offset, options.shown, options.total, options.noun)]),
			hstack(h, { gap: "2", className: "ml-auto" }, [
				h.span([], ["Page ", count(page), " of ", count(pages)]),
				button(
					h,
					{
						variant: "outline",
						size: "sm",
						isDisabled: !hasPrevious,
						attributes: [h.OnClick(options.onPage(-1))],
					},
					["Previous"],
				),
				button(
					h,
					{
						variant: "outline",
						size: "sm",
						isDisabled: !hasNext,
						attributes: [h.OnClick(options.onPage(1))],
					},
					["Next"],
				),
			]),
		],
	})
}
