// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * Infra list cells and footers (Effect UI), as `page/infra/kit/avg-peak` and `offset-pager`: the
 * `avg → peak` cell and the offset pager under a server-paged table.
 */
import type { Html } from "@effect/ui/html"
import { Button } from "@maple/views/kit/Button"
import { ListFooter } from "@maple/views/kit/ListFooter"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { pageRangeLabel } from "../../page/infra/kit/offset-pager"

export { pageRangeLabel } from "../../page/infra/kit/offset-pager"

export type AvgPeakOptions = Readonly<{
	avg: number
	peak: number
	format: (n: number) => string
	/** Extra tooltip line, e.g. how the source aggregates replicas. */
	note?: string | undefined
}>

/** The `avg → peak` tooltip trigger; its body is `AvgPeakContent`. */
export const AvgPeak = <M>(
	h: Html.H<M>,
	options: AvgPeakOptions,
	/** The page tooltip's trigger attributes; without them only the trigger renders. */
	trigger: Readonly<Record<string, string | undefined>> = { "data-base-ui-tooltip-trigger": "" },
) =>
	h.span
		.attrs({
			...trigger,
			class: "cursor-default text-2xs tabular-nums text-foreground",
			"data-slot": "tooltip-trigger",
		})
		.children(
			Typography(h, { tone: "muted" }).children(options.format(options.avg)),
			h.span.class("mx-1 text-foreground-faint").children("→"),
			options.format(options.peak),
		)

/** The breakdown under an `AvgPeak` trigger. */
export const AvgPeakContent = <M>(h: Html.H<M>, options: AvgPeakOptions) =>
	VStack(h, { gap: "1.5", className: "py-0.5" }).children(
		h.div
			.class("grid grid-cols-[auto_auto] gap-x-4 gap-y-0.5 tabular-nums")
			.children(
				Typography(h, { tone: "muted" }).children("Average"),
				h.span.class("text-right").children(options.format(options.avg)),
				Typography(h, { tone: "muted" }).children("Peak"),
				h.span.class("text-right").children(options.format(options.peak)),
			),
		Typography(h, { tone: "muted", as: "div" }).children(
			h.div.children("Over this window"),
			options.note !== undefined && h.div.children(options.note),
		),
	)

const count = (value: number) => value.toLocaleString("en-US")

export type OffsetPagerOptions<M> = Readonly<{
	offset: number
	shown: number
	total: number
	pageSize: number
	noun: string
	onPage: (direction: 1 | -1) => M
}>

/** Previous and Next under a server-paged table; `null` when every row fits one page. */
export const OffsetPager = <M>(h: Html.H<M>, options: OffsetPagerOptions<M>) => {
	const hasPrevious = options.offset > 0
	const hasNext = options.offset + options.shown < options.total
	if (!hasPrevious && !hasNext) return null
	const page = Math.floor(options.offset / options.pageSize) + 1
	const pages = Math.max(1, Math.ceil(options.total / options.pageSize))
	return ListFooter(h, {
		align: "start",
		className: "px-0 py-1",
		children: [
			h.span.children(pageRangeLabel(options.offset, options.shown, options.total, options.noun)),
			HStack(h, { gap: "2", className: "ml-auto" }).children(
				h.span.children("Page ", count(page), " of ", count(pages)),
				Button(h, { variant: "outline", size: "sm", isDisabled: !hasPrevious }, ["Previous"]).on(
					"click",
					options.onPage(-1),
				),
				Button(h, { variant: "outline", size: "sm", isDisabled: !hasNext }, ["Next"]).on(
					"click",
					options.onPage(1),
				),
			),
		],
	})
}
