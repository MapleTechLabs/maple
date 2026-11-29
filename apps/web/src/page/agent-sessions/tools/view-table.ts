import { formatNumber } from "@maple/ui/lib/format"
import { formatErrorRate } from "@maple/ui/lib/error-rate"
import { cn } from "@maple/ui/lib/utils"
import {
	breakdownKeyLabel,
	errorRate,
	formatDurationNs,
	toolsTableFooter,
} from "@maple/web-data/lib/tool-analytics"
import type { Html, HtmlBuilder } from "foldkit/html"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { AppRoute, hrefOf } from "../../../route"
import { emptyMessage } from "@maple/views/ui/empty"
import { errorState } from "@maple/views/ui/error-state"
import { icon } from "@maple/views/ui/icon"
import { skeletonList } from "@maple/views/ui/skeleton"
import type { ToolBreakdownRow, ToolPercentile, ToolSearch } from "../../kit/tools/model"
import { volumeSparkCell } from "../../kit/tools/spark"
import { toolDetailLinkSearch } from "../../kit/tools/model"
import {
	errorTone,
	shareCell,
	th,
	toolTableRow,
	toolTable,
	toolTableBody,
	toolTableFooter,
	toolTableHead,
} from "../../kit/tools/table"
import { relativeTime } from "../../kit/relative-time"
import { Message } from "./message"
import { typography, typographyClass } from "@maple/views/ui/typography"
import { hstack } from "@maple/views/ui/stack"
import { columnClass } from "@maple/views/ui/column"
import { swatch } from "@maple/views/ui/swatch"
import { Array as Arr } from "effect"
import { type SortState, sortRows } from "../../kit/table-sort"

type H = HtmlBuilder<Message>

export type ToolsTableInputs = Readonly<{
	rows: ReadonlyArray<ToolBreakdownRow>
	percentile: ToolPercentile
	search: ToolSearch
	sort: SortState
	sparkFor: (tool: string) => ReadonlyArray<number>
	colorFor: (tool: string) => string | undefined
	/** The spark colour, resolved for the canvas. */
	sparkColor: string
	isLoading: boolean
	failure: LoadFailure | undefined
	isWaiting: boolean
	nowMs: number
	timeZone: string
}>

const head = (h: H, sort: SortState): Html => {
	const sortable = (label: string, width: string, key: string, align?: "right", hidden?: string) =>
		th(h, {
			label,
			width,
			sortKey: key,
			sort,
			onSort: (sortKey) => Message.ClickedTableSort({ key: sortKey }),
			align,
			hidden,
		})
	return toolTableHead(h, [
		sortable("Tool", columnClass({ min: "0" }), "key"),
		th(h, { label: "Volume", width: "w-28 shrink-0", hidden: "hidden @min-[720px]/panel:flex" }),
		sortable("Calls", "w-20 shrink-0", "calls", "right"),
		sortable("P50", "w-20 shrink-0", "p50", "right", "hidden @min-[900px]/panel:flex"),
		sortable("P90", "w-20 shrink-0", "p90", "right"),
		sortable("P95", "w-20 shrink-0", "p95", "right", "hidden @min-[900px]/panel:flex"),
		sortable("Error rate", columnClass({ width: "36", shrink: false, inset: "6" }), "errorRate"),
		sortable("Errors", "w-20 shrink-0", "errors", "right", "hidden @min-[640px]/panel:flex"),
		sortable("Sessions", "w-20 shrink-0", "sessions", "right", "hidden @min-[640px]/panel:flex"),
		sortable("Last call", "w-24 shrink-0", "lastSeen", "right", "hidden @min-[800px]/panel:flex"),
		h.span([h.AriaHidden(true), h.Class("w-3.5 shrink-0")], []),
	])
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

const duration = (h: H, value: number, isDriving: boolean, hidden?: string): Html =>
	h.span(
		[
			h.Class(
				cn(
					"w-20 shrink-0 text-right font-mono text-xs tabular-nums",
					isDriving ? "text-foreground-soft" : "text-muted-foreground",
					hidden,
				),
			),
		],
		[formatDurationNs(value)],
	)

const cells = (h: H, row: Prepared, inputs: ToolsTableInputs, maxErrorRate: number): ReadonlyArray<Html> => {
	const color = inputs.colorFor(row.key)
	return [
		hstack(h, { gap: "2", shrink: true, grow: true, as: "span", className: "w-0" }, [
			swatch(h, {
				ariaHidden: true,
				color,
				className: color === undefined ? "bg-foreground-subtle" : undefined,
			}),
			h.span(
				[
					h.Class(
						cn(
							"block min-w-0 truncate font-mono",
							typographyClass({ size: "xs", tone: "foreground" }),
							row.key === inputs.search.tool && "font-medium",
						),
					),
					h.Title(breakdownKeyLabel(row.key)),
				],
				[breakdownKeyLabel(row.key)],
			),
		]),
		volumeSparkCell(h, {
			chartId: `tool-spark-${row.key}`,
			values: inputs.sparkFor(row.key),
			color: inputs.sparkColor,
			toMessage: (message) => Message.GotSparkMessage({ message }),
		}),
		h.span(
			[h.Class("w-20 shrink-0 text-right font-mono text-xs tabular-nums text-foreground")],
			[formatNumber(row.calls)],
		),
		duration(h, row.p50, inputs.percentile === "p50", "hidden @min-[900px]/panel:block"),
		duration(h, row.p90, inputs.percentile === "p90"),
		duration(h, row.p95, inputs.percentile === "p95", "hidden @min-[900px]/panel:block"),
		shareCell(h, {
			ratio: row.errorRate,
			max: maxErrorRate,
			label: formatErrorRate(row.errorRate),
			tone: errorTone(row.errorRate),
		}),
		h.span(
			[
				h.Class(
					cn(
						"hidden w-20 shrink-0 text-right font-mono text-xs tabular-nums @min-[640px]/panel:block",
						// The count takes the rate's tone, so one threshold colours both.
						row.errors > 0 ? errorTone(row.errorRate).text : "text-foreground-subtle",
					),
				),
			],
			[formatNumber(row.errors)],
		),
		h.span(
			[
				h.Class(
					"hidden w-20 shrink-0 text-right font-mono text-xs tabular-nums text-muted-foreground @min-[640px]/panel:block",
				),
			],
			[formatNumber(row.sessions)],
		),
		relativeTime(h, {
			value: row.lastSeen,
			variant: "orDate",
			nowMs: inputs.nowMs,
			timeZone: inputs.timeZone,
			className:
				"hidden w-24 shrink-0 text-right font-mono text-2xs tabular-nums text-foreground-subtle @min-[800px]/panel:block",
		}),
		hstack(
			h,
			{
				justify: "end",
				as: "span",
				className: typographyClass({ tone: "subtle", className: "w-3.5 shrink-0" }),
			},
			row.key === ""
				? []
				: [icon(h, "ChevronRightIcon", { size: 14, attributes: [h.AriaHidden(true)] })],
		),
	]
}

const body = (h: H, inputs: ToolsTableInputs): ReadonlyArray<Html> => {
	if (inputs.failure !== undefined)
		return [errorState(h, { failure: inputs.failure, title: "Couldn't load tools" })]
	if (inputs.isLoading)
		return [skeletonList(h, { rows: 3, rowClassName: "h-[38px]", className: "gap-1.5 px-2.5 py-3" })]
	if (inputs.rows.length === 0)
		return [emptyMessage(h, { mono: true, className: "py-12" }, ["No tool calls in this window"])]
	const prepared: ReadonlyArray<Prepared> = Arr.map(inputs.rows, (row) => ({
		...row,
		errorRate: errorRate(row),
	}))
	const maxErrorRate = Arr.reduce(prepared, 0, (max, row) => Math.max(max, row.errorRate))
	const linkSearch = toolDetailLinkSearch(inputs.search)
	return Arr.map(
		sortRows(prepared, inputs.sort, (row, key) => SORT_FIELDS.get(key)?.(row)),
		(row) =>
			row.key === ""
				? toolTableRow(h, { attributes: [h.Key(row.key)] }, cells(h, row, inputs, maxErrorRate))
				: toolTableRow(
						h,
						{
							isSelected: row.key === inputs.search.tool,
							href: hrefOf(
								AppRoute.AgentSessionTool({ toolName: row.key, search: linkSearch }),
							),
							attributes: [h.Key(row.key)],
						},
						cells(h, row, inputs, maxErrorRate),
					),
	)
}

/** Totals of rows that have not arrived are not totals: drawn once the read answered. */
const footerOf = (h: H, rows: ReadonlyArray<ToolBreakdownRow>): Html => {
	const footer = toolsTableFooter(rows)
	return toolTableFooter(h, footer.subject, footer.detail)
}

/** Every tool in the window, ranked; each row a click away from its own page. */
export const toolsTable = (h: H, inputs: ToolsTableInputs): Html =>
	h.section(
		[h.AriaLabel("Tools"), h.Class("@container/panel min-w-0 px-6 pt-5 pb-6")],
		[
			hstack(h, { gap: "2.5", align: "baseline", className: "pb-3 font-mono" }, [
				typography(h, { size: "xs", tone: "foreground", weight: "medium" }, ["Tools"]),
				typography(h, { size: "2xs", tone: "subtle", numeric: true, className: "leading-3.5" }, [
					formatNumber(inputs.rows.length),
				]),
			]),
			toolTable(h, [
				head(h, inputs.sort),
				toolTableBody(h, body(h, inputs), { isWaiting: inputs.isWaiting }),
			]),
			...(inputs.failure === undefined && !inputs.isLoading ? [footerOf(h, inputs.rows)] : []),
		],
	)
