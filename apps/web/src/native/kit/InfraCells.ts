// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * Infra list cells and footers (Effect UI), as `page/infra/kit/avg-peak` and `offset-pager`: the
 * `avg → peak` cell and the offset pager under a server-paged table.
 */
import type { Html } from "@effect/ui/html"
import { Button } from "@maple/views/kit/Button"
import { ListFooter } from "@maple/views/kit/ListFooter"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"

// Counts use `toLocaleString()` (en-US).
const count = (value: number) => value.toLocaleString("en-US")

/** "51-100 of 1,234 pods" for the toolbar of a page past the first. */
export const pageRangeLabel = (offset: number, shown: number, total: number, noun: string): string =>
	shown === 0
		? `0 of ${count(total)} ${noun}`
		: `${count(offset + 1)}-${count(offset + shown)} of ${count(total)} ${noun}`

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

/** An `AvgPeak` in a list's right-aligned column, shown from `lg`. */
export const AvgPeakColumn = <M>(h: Html.H<M>, options: AvgPeakOptions) =>
	h.div.class("hidden w-32 text-right lg:block").children(AvgPeak(h, options))

/** A fleet row's loading cells: the meta line under the name, and the two peak meters from `md`. */
export const RowMetaSkeleton = <M>(h: Html.H<M>) => Skeleton(h, { className: "mt-1.5 h-3 w-40" })

export const PeakMetersSkeleton = <M>(h: Html.H<M>) =>
	h.div
		.class("hidden w-44 space-y-1.5 md:block")
		.children(Skeleton(h, { className: "h-2.5 w-44" }), Skeleton(h, { className: "h-2.5 w-44" }))
