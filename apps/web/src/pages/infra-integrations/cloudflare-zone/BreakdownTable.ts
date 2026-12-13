// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The breakdown's toolbar and ranked table (Effect UI), as the Foldkit `cloudflare/zone/view-breakdown`. */
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { errorRateClass } from "@maple/ui/lib/error-rate"
import { EMPTY_VALUE, formatBytes, formatErrorRate, formatNumber, formatPercent } from "@maple/ui/lib/format"
import { cn } from "@maple/ui/lib/utils"
import { CompactSearchInput } from "@maple/views/kit/CompactSearchInput"
import { Pressable } from "@maple/views/kit/Pressable"
import { HStack } from "@maple/views/kit/Stack"
import { styleText } from "@maple/views/kit/style-text"
import { columnClass } from "@maple/views/kit/column.helpers"
import { stripClass } from "@maple/views/kit/rule.helpers"
import { hstackClass } from "@maple/views/kit/stack.helpers"
import { Number as Num, Array as Arr } from "effect"
import type { BreakdownTotal } from "../model/cloudflare/data"
import { type Sort, sortRowsByField } from "../../../kit/table-sort"
import { ColumnHead, DataTable, DataTableEmpty } from "../../../kit/DataTable"
import type { BreakdownSortKey, DimensionDef } from "./derive"

const ROW_CLASS = hstackClass({ gap: "4", className: stripClass("hoverRow") })

/** The row's background filled to its share. */
const shareBarStyle = (share: number): string | undefined => {
	const pct = Num.ReducerMin.combine(100, Num.multiply(share, 100))
	if (!Number.isFinite(pct) || pct < 0.5) return undefined
	const fill = "color-mix(in oklab, var(--primary) 14%, transparent)"
	return styleText({
		backgroundImage: `linear-gradient(to right, ${fill} 0%, ${fill} ${pct}%, transparent ${pct}%)`,
	})
}

export type ToolbarOptions<M> = Readonly<{
	search: string
	dimension: DimensionDef
	count: number
	meta: View.Content<M> | null
	onSearch: (value: string) => M
}>

/** The filter field over the listed rows, then the coverage or live note. */
export const Toolbar = <M>(h: Html.H<M>, options: ToolbarOptions<M>) =>
	HStack(h, {
		align: "center",
		justify: "between",
		wrap: true,
		className: "gap-x-3 gap-y-2 px-3 pb-2",
	}).children(
		CompactSearchInput(h, {
			value: options.search,
			placeholder: `Filter ${options.count} ${options.dimension.noun}`,
			ariaLabel: `Filter the listed ${options.dimension.noun}`,
			onInput: options.onSearch,
			onClear: options.onSearch(""),
			className: "min-w-0 max-w-xs flex-1",
		}),
		options.meta,
	)

export type BreakdownTableOptions<M> = Readonly<{
	dimension: DimensionDef
	rows: ReadonlyArray<BreakdownTotal>
	isWaiting: boolean
	emptyMessage: string
	sort: Sort<BreakdownSortKey>
	onSort: (key: BreakdownSortKey) => M
	/** Live rows are not page filters: the warehouse has no slice for them. */
	selected: ReadonlyArray<string> | null
	onToggle: (value: string) => M
}>

const KeyCell = <M>(h: Html.H<M>, options: BreakdownTableOptions<M>, row: BreakdownTotal) => {
	const label = row.key || EMPTY_VALUE
	const isSelected = options.selected?.includes(row.key) === true
	return options.selected === null
		? h.span.class("block max-w-full truncate font-mono text-xs text-foreground").children(label)
		: Pressable(h, {
				isSelected,
				className: cn(
					"max-w-full truncate rounded-xs font-mono text-xs underline-offset-2 hover:underline active:underline focus-visible:outline-1 focus-visible:outline-ring",
					isSelected ? "text-primary" : "text-foreground",
				),
			})
				.attr("title", `Filter this page by ${label}`)
				.on("click", options.onToggle(row.key))
				.children(label)
}

/** One ranked table: a row's key toggles it into the page filter. */
export const BreakdownTable = <M>(h: Html.H<M>, options: BreakdownTableOptions<M>) => {
	const sorted = sortRowsByField(options.rows, options.sort)
	const head = (label: string, key: BreakdownSortKey, width: string, hidden?: string) =>
		ColumnHead(h, {
			label,
			width,
			hidden,
			align: key === "key" ? "left" : "right",
			sort: { onSort: options.onSort(key), isActive: options.sort.key === key, dir: options.sort.dir },
		})
	const { dimension } = options
	return DataTable(
		h,
		{ ariaLabel: `${dimension.column} breakdown`, isWaiting: options.isWaiting },
		[
			head(dimension.column, "key", columnClass({ min: "56" })),
			head("Requests", "requests", "w-28"),
			head("Error rate", "errorRate", "w-24"),
			head("Bandwidth", "bytes", "w-24", "hidden md:flex"),
		],
		sorted.length === 0
			? [DataTableEmpty(h, [options.emptyMessage])]
			: Arr.map(sorted, (row) =>
					h.div
						.key(row.key)
						.attrs({ class: ROW_CLASS, style: shareBarStyle(row.share) })
						.children(
							h.div.class("w-0 min-w-56 flex-1 truncate").children(KeyCell(h, options, row)),
							h.div
								.attrs({
									class: "w-28 text-right text-xs tabular-nums text-foreground-soft",
									title: `${formatPercent(row.share)} of listed requests`,
								})
								.children(formatNumber(row.requests)),
							h.div
								.class(
									cn("w-24 text-right text-xs tabular-nums", errorRateClass(row.errorRate)),
								)
								.children(formatErrorRate(row.errorRate)),
							h.div
								.class(
									"hidden w-24 text-right text-xs tabular-nums text-foreground-soft md:block",
								)
								.children(formatBytes(row.bytes)),
						),
				),
	)
}
