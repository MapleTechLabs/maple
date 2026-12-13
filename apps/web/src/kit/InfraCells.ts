// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * Infra list cells and footers (Effect UI), as `page/infra/kit/avg-peak` and `offset-pager`: the
 * `avg → peak` cell and the offset pager under a server-paged table.
 */
import * as Num from "effect/Number"
import { ceil, floor } from "@maple/math"
import type { Html } from "effect/ui/html"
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
		: `${count(Num.increment(offset))}-${count(Num.sum(offset, shown))} of ${count(total)} ${noun}`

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
	const hasNext = Num.sum(options.offset, options.shown) < options.total
	if (!hasPrevious && !hasNext) return null
	const page = Num.increment(floor(Num.divideUnsafe(options.offset, options.pageSize)))
	const pages = Num.ReducerMax.combine(1, ceil(Num.divideUnsafe(options.total, options.pageSize)))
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

/**
 * A fleet list's lanes key on the page column, which the sidebar narrows: each shows once the row holds
 * it (padding 32 + name 256 + 16 per gap + the lanes before it + last seen 96) plus 56 of slack for the
 * page gutter and a classic scrollbar. Without the meter lane the meters read under the name; a phone
 * shows the status badge, not the age (needs 400).
 */
export const FLEET_LANES = {
	meters: "hidden w-82 @min-[800px]/page:block",
	metersHead: "hidden @min-[800px]/page:flex",
	metersUnderName: "mt-2 @min-[800px]/page:hidden",
	first: "hidden w-32 text-right @min-[944px]/page:block",
	firstHead: "hidden @min-[944px]/page:flex",
	second: "hidden w-32 text-right @min-[1088px]/page:block",
	secondHead: "hidden @min-[1088px]/page:flex",
	lastSeen: "hidden w-24 text-right @min-[456px]/page:block",
	lastSeenHead: "hidden @min-[456px]/page:flex",
} as const

/** An `AvgPeak` in a list's right-aligned column: the first or second lane after the meters. */
export const AvgPeakColumn = <M>(h: Html.H<M>, options: AvgPeakOptions, lane: "first" | "second") =>
	h.div.class(FLEET_LANES[lane]).children(AvgPeak(h, options))

/** A fleet row's loading cells: the meta line under the name (with the meters on a narrow page). */
export const RowMetaSkeleton = <M>(h: Html.H<M>) => [
	Skeleton(h, { className: "mt-1.5 h-3 w-40" }),
	Skeleton(h, { className: "mt-2 h-6 w-48 @min-[800px]/page:hidden" }),
]

/** The rest of a fleet row's loading cells: the meter lane, the two avg/peak lanes, last seen. */
export const LaneSkeletons = <M>(h: Html.H<M>) => [
	Skeleton(h, { className: "hidden h-6 w-82 @min-[800px]/page:block" }),
	Skeleton(h, { className: "hidden h-3 w-32 @min-[944px]/page:block" }),
	Skeleton(h, { className: "hidden h-3 w-32 @min-[1088px]/page:block" }),
	Skeleton(h, { className: "hidden h-3 w-24 @min-[456px]/page:block" }),
]
