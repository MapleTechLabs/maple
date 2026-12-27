/** The Tools tab's table: every tool in the window, ranked; each row a click away from its own page. */
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { formatErrorRate } from "@maple/ui/lib/error-rate"
import { formatNumber } from "@maple/ui/lib/format"
import { cn } from "@maple/ui/lib/utils"
import type * as Chart from "@maple/views/charts/chart"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { EmptyMessage } from "@maple/views/kit/Empty"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Icon } from "@maple/views/kit/Icon"
import { SkeletonList } from "@maple/views/kit/Skeleton"
import { HStack } from "@maple/views/kit/Stack"
import { Swatch } from "@maple/views/kit/Swatch"
import { Typography } from "@maple/views/kit/Typography"
import { columnClass } from "@maple/views/kit/column.helpers"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import {
	breakdownKeyLabel,
	errorRate,
	formatDurationNs,
	toolsTableFooter,
} from "@maple/web-data/lib/tool-analytics"
import { Number as Num, Array as Arr } from "effect"
import { type SortState, sortRows } from "../../../kit/table-sort"
import {
	type ToolBreakdownRow,
	toolDetailLinkSearch,
	type ToolPercentile,
	type ToolSearch,
} from "../../../kit/tools/model"
import { errorTone } from "../../../kit/tools/error-tone"
import { AppRoute, hrefOf } from "../../../route"
import { RelativeTime } from "../../../kit/RelativeTime"
import {
	ShareCell,
	Th,
	ToolTable,
	ToolTableBody,
	ToolTableFooter,
	ToolTableHead,
	ToolTableRow,
} from "../../../kit/ToolTable"
import { VolumeSparkCell } from "../../../kit/ToolSpark"

export type ToolsTableOptions<M> = Readonly<{
	rows: ReadonlyArray<ToolBreakdownRow>
	percentile: ToolPercentile
	search: ToolSearch
	sort: SortState
	onSort: (key: string) => M
	sparkFor: (tool: string) => ReadonlyArray<number>
	colorFor: (tool: string) => string | undefined
	/** The spark colour, resolved for the canvas. */
	sparkColor: string
	onSpark: (message: Chart.Message) => M
	isLoading: boolean
	failure: LoadFailure | undefined
	onRetry: M
	isWaiting: boolean
	nowMs: number
	timeZone: string
}>

const Head = <M>(h: Html.H<M>, options: ToolsTableOptions<M>) => {
	const sortable = (label: string, width: string, key: string, align?: "right", hidden?: string) =>
		Th(h, { label, width, sortKey: key, sort: options.sort, onSort: options.onSort, align, hidden })
	return ToolTableHead(h).children(
		sortable("Tool", columnClass({ min: "32" }), "key"),
		Th(h, { label: "Volume", width: "w-28 shrink-0", hidden: "hidden @min-[720px]/panel:flex" }),
		sortable("Calls", "w-20 shrink-0", "calls", "right"),
		sortable("P50", "w-20 shrink-0", "p50", "right", "hidden @min-[1120px]/panel:flex"),
		sortable("P90", "w-20 shrink-0", "p90", "right"),
		sortable("P95", "w-20 shrink-0", "p95", "right", "hidden @min-[1120px]/panel:flex"),
		sortable("Error rate", columnClass({ width: "36", shrink: false, inset: "6" }), "errorRate"),
		sortable("Errors", "w-20 shrink-0", "errors", "right", "hidden @min-[828px]/panel:flex"),
		sortable("Sessions", "w-20 shrink-0", "sessions", "right", "hidden @min-[828px]/panel:flex"),
		sortable("Last call", "w-24 shrink-0", "lastSeen", "right", "hidden @min-[940px]/panel:flex"),
		h.span.attrs({ "aria-hidden": "true", class: "w-3.5 shrink-0" }),
	)
}

type Prepared = ToolBreakdownRow & { readonly errorRate: number }

const SORT_FIELDS = new Map<string, (row: Prepared) => string | number>([
	["key", (row) => row.key],
	["calls", (row) => row.calls],
	["p50", (row) => row.p50],
	["p90", (row) => row.p90],
	["p95", (row) => row.p95],
	["errorRate", (row) => row.errorRate],
	["errors", (row) => row.errors],
	["sessions", (row) => row.sessions],
	["lastSeen", (row) => row.lastSeen],
])

const Duration = <M>(h: Html.H<M>, value: number, isDriving: boolean, hidden?: string) =>
	h.span
		.class(
			cn(
				"w-20 shrink-0 text-right text-xs tabular-nums",
				isDriving ? "text-foreground-soft" : "text-muted-foreground",
				hidden,
			),
		)
		.children(formatDurationNs(value))

const Cells = <M>(
	h: Html.H<M>,
	row: Prepared,
	options: ToolsTableOptions<M>,
	maxErrorRate: number,
): ReadonlyArray<View.Content<M>> => {
	const color = options.colorFor(row.key)
	const label = breakdownKeyLabel(row.key)
	return [
		HStack(h, { gap: "2", shrink: true, grow: true, as: "span", className: "w-0 min-w-32" }).children(
			Swatch(h, {
				ariaHidden: true,
				color,
				className: color === undefined ? "bg-foreground-subtle" : undefined,
			}),
			h.span
				.attrs({
					class: cn(
						"block min-w-0 truncate font-mono",
						typographyClass({ size: "xs", tone: "foreground" }),
						row.key === options.search.tool && "font-medium",
					),
					title: label,
				})
				.children(label),
		),
		VolumeSparkCell(h, {
			chartId: `tool-spark-${row.key}`,
			values: options.sparkFor(row.key),
			color: options.sparkColor,
			onMessage: options.onSpark,
		}),
		h.span
			.class("w-20 shrink-0 text-right text-xs tabular-nums text-foreground")
			.children(formatNumber(row.calls)),
		Duration(h, row.p50, options.percentile === "p50", "hidden @min-[1120px]/panel:block"),
		Duration(h, row.p90, options.percentile === "p90"),
		Duration(h, row.p95, options.percentile === "p95", "hidden @min-[1120px]/panel:block"),
		ShareCell(h, {
			ratio: row.errorRate,
			max: maxErrorRate,
			label: formatErrorRate(row.errorRate),
			tone: errorTone(row.errorRate),
		}),
		h.span
			.class(
				cn(
					"hidden w-20 shrink-0 text-right text-xs tabular-nums @min-[828px]/panel:block",
					// The count takes the rate's tone, so one threshold colours both.
					row.errors > 0 ? errorTone(row.errorRate).text : "text-foreground-subtle",
				),
			)
			.children(formatNumber(row.errors)),
		h.span
			.class(
				"hidden w-20 shrink-0 text-right text-xs tabular-nums text-muted-foreground @min-[828px]/panel:block",
			)
			.children(formatNumber(row.sessions)),
		RelativeTime(h, {
			value: row.lastSeen,
			variant: "orDate",
			nowMs: options.nowMs,
			timeZone: options.timeZone,
			className:
				"hidden w-24 shrink-0 text-right text-2xs tabular-nums text-foreground-subtle @min-[940px]/panel:block",
		}),
		HStack(h, {
			justify: "end",
			as: "span",
			className: typographyClass({ tone: "subtle", className: "w-3.5 shrink-0" }),
		}).children(row.key !== "" && Icon(h, "ChevronRightIcon", { size: 14 }).attr("aria-hidden", "true")),
	]
}

const Body = <M>(h: Html.H<M>, options: ToolsTableOptions<M>): ReadonlyArray<View.Content<M>> => {
	if (options.failure !== undefined)
		return [
			ErrorState(h, {
				failure: options.failure,
				title: "Couldn't load tools",
				onRetry: options.onRetry,
			}),
		]
	if (options.isLoading)
		return [SkeletonList(h, { rows: 3, rowClassName: "h-[38px]", className: "gap-1.5 px-3 py-3" })]
	if (options.rows.length === 0) {
		const { service, model, env, tool, q, failing } = options.search
		const isFiltered =
			failing === true || Arr.some([service, model, env, tool, q], (value) => value !== undefined)
		return [
			EmptyMessage(h, { mono: true, className: "py-12" }).children(
				isFiltered
					? "No tool calls in this window match the filters"
					: "No tool calls in this window",
			),
		]
	}
	const prepared: ReadonlyArray<Prepared> = Arr.map(options.rows, (row) => ({
		...row,
		errorRate: errorRate(row),
	}))
	const maxErrorRate = Arr.reduce(prepared, 0, (max, row) => Num.ReducerMax.combine(max, row.errorRate))
	const linkSearch = toolDetailLinkSearch(options.search)
	return Arr.map(
		sortRows(prepared, options.sort, (row, key) => SORT_FIELDS.get(key)?.(row)),
		(row) =>
			(row.key === ""
				? ToolTableRow(h, {})
				: ToolTableRow(h, {
						isSelected: row.key === options.search.tool,
						href: hrefOf(AppRoute.AgentSessionTool({ toolName: row.key, search: linkSearch })),
					})
			)
				.key(row.key)
				.children(Cells(h, row, options, maxErrorRate)),
	)
}

export const ToolsTable = <M>(h: Html.H<M>, options: ToolsTableOptions<M>) => {
	// Totals of rows that have not arrived are not totals: drawn once the read answered.
	const footer = toolsTableFooter(options.rows)
	return h.section
		.attrs({ "aria-label": "Tools", class: "@container/panel min-w-0 px-(--page-gutter) pt-5 pb-6" })
		.children(
			HStack(h, { gap: "2.5", align: "baseline", className: "pb-3" }).children(
				Typography(h, { size: "xs", tone: "foreground", weight: "medium" }).children("Tools"),
				Typography(h, {
					size: "2xs",
					tone: "subtle",
					numeric: true,
					className: "leading-3.5",
				}).children(formatNumber(options.rows.length)),
			),
			ToolTable(h).children(
				Head(h, options),
				ToolTableBody(h, { isWaiting: options.isWaiting }).children(Body(h, options)),
			),
			options.failure === undefined &&
				!options.isLoading &&
				ToolTableFooter(h, footer.subject, footer.detail),
		)
}
