import { formatNumber } from "@maple/ui/lib/format"
import { refreshingClass } from "@maple/ui/lib/refreshing"
import { cn } from "@maple/ui/lib/utils"
import type { Html, HtmlBuilder } from "foldkit/html"
import { badge } from "@maple/views/ui/display"
import { listFooter } from "@maple/views/ui/list-footer"
import {
	ROW_LINK_LIFT,
	rowLink,
	table,
	tableBody,
	tableCell,
	tableHead,
	tableHeader,
	tableRow,
} from "@maple/views/ui/table"
import { tableSkeleton } from "@maple/views/ui/table-skeleton"
import { rowFocusAttributes } from "@maple/views/ui/row-focus"
import { truncatedText } from "@maple/views/ui/truncated-text"
import { emptyValue } from "@maple/views/ui/values"
import { serviceLabel } from "@maple/views/ui/service-label"
import { metricTypeBadge } from "@maple/views/ui/metric-type"
import type { MetricRow } from "../shared"
import { Message } from "./message"
import type { Model } from "./model"
import { FOOTER_CLASS } from "./derive"
import { metricLink } from "./update"
import { relativeTime } from "../../kit/relative-time"
import { vstack } from "@maple/views/ui/stack"
import { Array as Arr } from "effect"
import { promqlNamesFor } from "@maple/query-engine/promql"
import { typography } from "@maple/views/ui/typography"

type H = HtmlBuilder<Message>

const MD_CELL = "hidden md:table-cell"

export const loadingTable = (h: H): Html =>
	tableSkeleton(h, {
		columns: [
			{ header: "Metric name", headClassName: "w-[40%]", skeleton: "w-48" },
			{
				header: "Type",
				headClassName: `${MD_CELL} w-24`,
				cellClassName: MD_CELL,
				skeleton: "w-16",
			},
			{
				header: "Service",
				headClassName: `${MD_CELL} w-32`,
				cellClassName: MD_CELL,
				skeleton: "w-20",
			},
			{
				header: "Points",
				headClassName: `${MD_CELL} w-24`,
				cellClassName: MD_CELL,
				skeleton: "w-12",
			},
			{
				header: "Last seen",
				headClassName: `${MD_CELL} w-24`,
				cellClassName: MD_CELL,
				skeleton: "w-16",
			},
		],
		rows: 10,
		tableClassName: "table-fixed",
	})

/** The names PromQL reads the metric by, under its OTel name. */
const promqlLine = (h: H, metric: MetricRow): ReadonlyArray<Html> => {
	const names = promqlNamesFor({ ...metric, unit: metric.metricUnit })
	const text = Arr.join(names, ", ")
	return names.length === 0 || text === metric.metricName
		? []
		: [
				typography(
					h,
					{
						size: "3xs",
						tone: "muted",
						mono: true,
						truncate: true,
						attributes: [h.Title(`PromQL: ${text}`)],
					},
					[text],
				),
			]
}

const metricRow = (h: H, model: Model, metric: MetricRow, timeZone: string, isFocused: boolean): Html =>
	tableRow(
		h,
		[
			tableCell(h, [
				vstack(h, { gap: "0.5", shrink: true }, [
					rowLink(
						h,
						{
							href: metricLink(model, metric.metricName, metric.metricType),
							className: "block min-w-0",
						},
						[
							truncatedText(h, {
								text: metric.metricName,
								mono: true,
								className: cn("text-xs", ROW_LINK_LIFT),
							}),
						],
					),
					...promqlLine(h, metric),
					...(metric.metricDescription === ""
						? []
						: [
								typography(h, { size: "3xs", tone: "muted", className: "line-clamp-1" }, [
									metric.metricDescription,
								]),
							]),
				]),
			]),
			tableCell(h, [metricTypeBadge(h, metric.metricType)], MD_CELL),
			tableCell(
				h,
				[
					metric.serviceName === ""
						? emptyValue(h, "text-xs")
						: badge(
								h,
								{
									variant: "outline",
									size: "xs",
									className: "max-w-full",
								},
								[serviceLabel(h, { serviceName: metric.serviceName, dot: "sm" })],
							),
				],
				`${MD_CELL} overflow-hidden`,
			),
			tableCell(h, [formatNumber(metric.dataPointCount)], `${MD_CELL} font-mono text-xs`),
			tableCell(
				h,
				[relativeTime(h, { value: metric.lastSeen, nowMs: model.nowMs, timeZone })],
				`${MD_CELL} text-xs text-muted-foreground`,
			),
		],
		"hover:bg-surface-sunken active:bg-surface-sunken",
		rowFocusAttributes(h, isFocused),
	)

/** The loaded table: rows up to `tableLimit`, dimmed while the next page loads. */
export const metricsTable = (
	h: H,
	model: Model,
	rows: ReadonlyArray<MetricRow>,
	isWaiting: boolean,
	timeZone: string,
): Html => {
	const metrics = rows.slice(0, model.tableLimit)
	const hasMore = rows.length > model.tableLimit
	return h.div(
		[h.Class(cn("space-y-4", refreshingClass(isWaiting))), ...(isWaiting ? [h.AriaBusy(true)] : [])],
		[
			h.div(
				[h.Class("rounded-md border overflow-auto")],
				[
					table(h, { className: "table-fixed" }, [
						tableHeader(h, [
							tableRow(h, [
								tableHead(h, ["Metric name"], "w-[40%]"),
								tableHead(h, ["Type"], "w-24"),
								tableHead(h, ["Service"], "w-32"),
								tableHead(h, ["Points"], "w-24"),
								tableHead(h, ["Last seen"], "w-24"),
							]),
						]),
						tableBody(
							h,
							Arr.map(metrics, (metric, index) =>
								metricRow(h, model, metric, timeZone, model.focusedIndex === index),
							),
						),
					]),
				],
			),
			listFooter(h, {
				shown: metrics.length,
				noun: "metrics",
				hasMore,
				isLoading: isWaiting,
				onLoadMore: Message.ClickedLoadMoreTable(),
				align: "start",
				className: FOOTER_CLASS,
			}) ?? h.empty,
		],
	)
}
