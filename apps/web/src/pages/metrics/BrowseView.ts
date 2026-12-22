/** `/metrics`' view pieces: the type filter's rows, the card grid and the table. */
import type { View } from "effect/ui"
import { Html } from "effect/ui/html"
import { promqlNamesFor } from "@maple/query-client/promql"
import { formatNumber } from "@maple/ui/lib/format"
import { refreshingClass } from "@maple/ui/lib/refreshing"
import { validateCssColor } from "@maple/ui/lib/sanitizers"
import { cn } from "@maple/ui/lib/utils"
import { CardButton } from "@maple/views/kit/CardButton"
import { resolveColor, type ThemeColors } from "@maple/views/kit/charts/ChartEnv"
import { Sparkline } from "@maple/views/kit/charts/Sparkline"
import { Badge } from "@maple/views/kit/Display"
import { ListFooter } from "@maple/views/kit/ListFooter"
import {
	METRIC_TYPE_COLORS,
	MetricTemporalityBadge,
	metricTemporalityLabel,
	MetricTypeBadge,
} from "@maple/views/kit/MetricType"
import { rowFocusAttributes } from "@maple/views/kit/RowFocus"
import type { SelectOption } from "@maple/views/kit/Select"
import { ServiceLabel } from "@maple/views/kit/ServiceLabel"
import { Skeleton, SkeletonList } from "@maple/views/kit/Skeleton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import {
	RowLink,
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@maple/views/kit/Table"
import { TableSkeleton } from "@maple/views/kit/TableSkeleton"
import { TruncatedText } from "@maple/views/kit/TruncatedText"
import { Typography } from "@maple/views/kit/Typography"
import { EmptyValue } from "@maple/views/kit/Values"
import { ROW_LINK_LIFT } from "@maple/views/kit/table.helpers"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { Number as Num, Array as Arr, Option } from "effect"
import {
	entryKey,
	FOOTER_CLASS,
	gridPages,
	gridTotal,
	PAGE_SIZE,
	type PreviewEntry,
	sparklineValues,
	TABLE_MAX_LIMIT,
	toEntries,
} from "./browse-derive"
import type { MetricRow } from "./shared"
import { RelativeTime } from "../../kit/RelativeTime"
import type { MetricsSummaryRow, SparklinePoint } from "../../queries/metrics"

/** The type filter's menu rows: the counts live in the menu (decoration; a failed summary hides them). */
export const typeItem =
	<M>(h: Html.H<M>, summary: Option.Option<ReadonlyArray<MetricsSummaryRow>>) =>
	(option: SelectOption): View.Children<M, never> => {
		const rows = Option.getOrUndefined(summary)
		const row = Option.flatMap(summary, (all) =>
			Arr.findFirst(all, (candidate) => candidate.metricType === option.value),
		)
		const count = Option.getOrUndefined(
			Option.map(Option.fromUndefinedOr(rows), (rows) =>
				option.value === "all"
					? Arr.reduce(rows, 0, (total, next) => Num.sum(total, next.metricCount))
					: Option.match(row, { onNone: () => 0, onSome: (found) => found.metricCount }),
			),
		)
		const dataPoints =
			option.value === "all"
				? Option.getOrUndefined(
						Option.map(Option.fromUndefinedOr(rows), (rows) =>
							Arr.reduce(rows, 0, (total, next) => Num.sum(total, next.dataPointCount)),
						),
					)
				: Option.getOrUndefined(Option.map(row, (found) => found.dataPointCount))
		return [
			HStack(h, { gap: "6", align: "center", justify: "between", as: "span", className: "w-full" })
				.attr(
					"title",
					Option.getOrUndefined(
						Option.map(
							Option.fromUndefinedOr(dataPoints),
							(dataPoints) => `${formatNumber(dataPoints)} data points`,
						),
					),
				)
				.children(
					option.label,
					count !== undefined &&
						Typography(h, { tone: "muted", numeric: true }).children(String(count)),
				),
		]
	}

// --- the grid -----------------------------------------------------------------------------------

const GRID_CLASS = "grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4"

export const LoadingGrid = <M>(h: Html.H<M>) =>
	SkeletonList(h, { rows: 8, rowClassName: "h-32", className: GRID_CLASS })

/** One grid page's sparklines, folded: points by metric, still loading, and the types that failed. */
export type PageSparklines = Readonly<{
	pointsByMetric: ReadonlyMap<string, ReadonlyArray<SparklinePoint>>
	isLoading: boolean
	failedTypes: ReadonlySet<string>
}>

export type GridOptions<M> = Readonly<{
	rows: ReadonlyArray<MetricRow>
	visiblePages: number
	theme: ThemeColors
	sparklinesOf: (page: ReadonlyArray<PreviewEntry>) => PageSparklines
	onOpen: (entry: PreviewEntry) => M
	onLoadMore: M
	onSparkline: M
}>

const finiteOrZero = (value: number) => (Number.isFinite(value) ? value : 0)

const SparklineChart = <M>(
	h: Html.H<M>,
	theme: ThemeColors,
	entry: PreviewEntry,
	values: ReadonlyArray<number>,
	onSparkline: M,
) => {
	const token =
		validateCssColor(METRIC_TYPE_COLORS.get(entry.metricType) ?? "var(--chart-1)") ?? "var(--chart-1)"
	return h.div.class("h-full w-full").children(
		Sparkline(h, {
			chartId: `metric-spark-${entryKey(entry.metricName, entry.metricType)}`,
			values,
			color: resolveColor(theme, token),
			className: "h-full w-full",
			revision: 0,
			curve: "monotone",
			fillOpacity: [0.35, 0],
			onMessage: () => onSparkline,
		}),
	)
}

/** `cumulative: Each data point is…`, or no tooltip when no temporality is known. */
const temporalityTitle = (temporalities: PreviewEntry["temporalities"]): string | undefined =>
	Option.getOrUndefined(
		Option.map(
			Option.fromNullOr(metricTemporalityLabel(temporalities)),
			({ label, title }) => `${label}: ${title}`,
		),
	)

const PreviewCard = <M>(
	h: Html.H<M>,
	options: GridOptions<M>,
	entry: PreviewEntry,
	sparklines: PageSparklines,
) => {
	const points = sparklines.pointsByMetric.get(entryKey(entry.metricName, entry.metricType)) ?? []
	const values = Arr.map(sparklineValues(entry.metricType, points), finiteOrZero)
	const status = sparklines.failedTypes.has(entry.metricType)
		? "Preview unavailable"
		: "Not enough datapoints for a preview"
	return CardButton(h, { className: "flex flex-col gap-2 p-3" })
		.key(entryKey(entry.metricName, entry.metricType))
		.on("click", options.onOpen(entry))
		.children(
			HStack(h, { gap: "2", align: "start", justify: "between", className: "w-full" }).children(
				TruncatedText(h, {
					text: entry.metricName,
					mono: true,
					className: typographyClass({ size: "xs", weight: "medium" }),
				}),
				// A card leaves the name about 24 characters: the temporality is the type's tooltip
				// here, and a badge in the table and on the metric's page.
				h.span
					.class("shrink-0")
					.attr("title", temporalityTitle(entry.temporalities))
					.children(MetricTypeBadge(h, entry.metricType)),
			),
			h.div.class("h-12 w-full").children(
				values.length >= 2
					? SparklineChart(h, options.theme, entry, values, options.onSparkline)
					: sparklines.isLoading
						? Skeleton(h, { className: "h-full w-full" })
						: HStack(h, {
								align: "center",
								className: "h-full text-3xs text-muted-foreground",
							}).children(status),
			),
			HStack(h, {
				gap: "2",
				align: "center",
				justify: "between",
				className: "w-full text-3xs text-muted-foreground",
			}).children(
				Typography(h, { truncate: true }).children(
					entry.serviceNames.length === 1
						? (entry.serviceNames[0] ?? "")
						: `${entry.serviceNames.length} services`,
				),
				HStack(h, { gap: "1.5", as: "span", className: "shrink-0" }).children(
					entry.metricUnit !== "" &&
						Badge(h, { variant: "outline", size: "xs", mono: true }).children(entry.metricUnit),
					entry.metricType === "sum" ? "datapoints/interval" : "avg",
				),
			),
		)
}

/** The loaded grid: every mounted page of cards, then the footer. */
export const PreviewGrid = <M>(h: Html.H<M>, options: GridOptions<M>) => {
	const entries = toEntries(options.rows)
	const shown = Num.ReducerMin.combine(Num.multiply(options.visiblePages, PAGE_SIZE), entries.length)
	const pages = gridPages(entries, options.visiblePages)
	return h.div.class("space-y-3").children(
		h.div.class(GRID_CLASS).children(
			Arr.flatMap(pages, (page) => {
				const sparklines = options.sparklinesOf(page)
				return Arr.map(page, (entry) => PreviewCard(h, options, entry, sparklines))
			}),
		),
		ListFooter(h, {
			shown,
			...gridTotal(options.rows.length, entries.length, shown),
			noun: "metrics",
			hasMore: entries.length > shown,
			onLoadMore: options.onLoadMore,
			align: "start",
			className: FOOTER_CLASS,
		}),
	)
}

// --- the table ----------------------------------------------------------------------------------

/** Each column joins at the page width that still leaves the metric's name 200px. */
const LANE = {
	type: "hidden @min-[480px]/page:table-cell",
	service: "hidden @min-[540px]/page:table-cell",
	points: "hidden @min-[640px]/page:table-cell",
	lastSeen: "hidden @min-[730px]/page:table-cell",
} as const
/** Room for the type badge and the temporality badge beside it. */
const TYPE_COLUMN = "w-44"

/** The keyboard-focused row, which a step scrolls into view. */
export const MetricsFocusedRow = Html.ref("MetricsFocusedRow", "tr")

export const LoadingTable = <M>(h: Html.H<M>) =>
	TableSkeleton(h, {
		columns: [
			{ header: "Metric name", skeleton: "w-48" },
			{
				header: "Type",
				headClassName: cn(LANE.type, TYPE_COLUMN),
				cellClassName: LANE.type,
				skeleton: "w-16",
			},
			{
				header: "Service",
				headClassName: cn(LANE.service, "w-32"),
				cellClassName: LANE.service,
				skeleton: "w-20",
			},
			{
				header: "Points",
				headClassName: cn(LANE.points, "w-24"),
				cellClassName: LANE.points,
				skeleton: "w-12",
			},
			{
				header: "Last seen",
				headClassName: cn(LANE.lastSeen, "w-24"),
				cellClassName: LANE.lastSeen,
				skeleton: "w-16",
			},
		],
		rows: 10,
		tableClassName: "table-fixed",
	})

/** The names PromQL reads the metric by, under its OTel name. */
const PromqlLine = <M>(h: Html.H<M>, metric: MetricRow) => {
	const names = promqlNamesFor({ ...metric, unit: metric.metricUnit })
	const text = Arr.join(names, ", ")
	return names.length === 0 || text === metric.metricName
		? null
		: Typography(h, { size: "3xs", tone: "muted", mono: true, truncate: true })
				.attr("title", `PromQL: ${text}`)
				.children(text)
}

export type TableOptions<M> = Readonly<{
	rows: ReadonlyArray<MetricRow>
	limit: number
	isWaiting: boolean
	focusedIndex: number | null
	nowMs: number
	timeZone: string
	hrefOf: (metric: MetricRow) => string
	onLoadMore: M
}>

// Built through `h.lazy` on plain values: a focus move redraws two rows, not the up to 1000 on screen.
const MetricTableRow = <M>(
	h: Html.H<M>,
	metric: MetricRow,
	href: string,
	isFocused: boolean,
	nowMs: number,
	timeZone: string,
) => {
	const row = TableRow(h, "hover:bg-surface-sunken active:bg-surface-sunken").attrs(
		rowFocusAttributes(isFocused),
	)
	return (isFocused ? row.ref(MetricsFocusedRow) : row).children(
		TableCell(h).children(
			VStack(h, { gap: "0.5", shrink: true }).children(
				RowLink(h, { href, className: "block min-w-0" }).children(
					TruncatedText(h, {
						text: metric.metricName,
						mono: true,
						className: cn("text-xs", ROW_LINK_LIFT),
					}),
				),
				PromqlLine(h, metric),
				metric.metricDescription !== "" &&
					Typography(h, { size: "3xs", tone: "muted", className: "line-clamp-1" }).children(
						metric.metricDescription,
					),
			),
		),
		TableCell(h, LANE.type).children(
			HStack(h, { gap: "1", wrap: true }).children(
				MetricTypeBadge(h, metric.metricType),
				MetricTemporalityBadge(h, metric.temporalities),
			),
		),
		TableCell(h, cn(LANE.service, "overflow-hidden")).children(
			metric.serviceName === ""
				? EmptyValue(h, "text-xs")
				: Badge(h, { variant: "outline", size: "xs", className: "max-w-full" }).children(
						ServiceLabel(h, { serviceName: metric.serviceName, dot: "sm" }),
					),
		),
		TableCell(h, cn(LANE.points, typographyClass({ size: "xs", numeric: true }))).children(
			formatNumber(metric.dataPointCount),
		),
		TableCell(h, cn(LANE.lastSeen, typographyClass({ size: "xs", tone: "muted" }))).children(
			RelativeTime(h, { value: metric.lastSeen, nowMs, timeZone }),
		),
	)
}

/** The loaded table: rows up to `limit`, dimmed while the next page loads. */
export const MetricsTable = <M>(h: Html.H<M>, options: TableOptions<M>) => {
	const metrics = Arr.take(options.rows, options.limit)
	const hasMore = options.rows.length > options.limit
	return h.div
		.attrs({
			class: cn("space-y-4", refreshingClass(options.isWaiting)),
			"aria-busy": options.isWaiting ? "true" : undefined,
		})
		.children(
			h.div
				.class("rounded-md border overflow-auto")
				.children(
					Table(h, { className: "table-fixed" }).children(
						TableHeader(h).children(
							TableRow(h).children(
								TableHead(h, ["Metric name"]),
								TableHead(h, ["Type"], cn(LANE.type, TYPE_COLUMN)),
								TableHead(h, ["Service"], cn(LANE.service, "w-32")),
								TableHead(h, ["Points"], cn(LANE.points, "w-24")),
								TableHead(h, ["Last seen"], cn(LANE.lastSeen, "w-24")),
							),
						),
						TableBody(h).children(
							Arr.map(metrics, (metric, index) =>
								h.lazy(
									MetricTableRow<M>,
									metric,
									options.hrefOf(metric),
									options.focusedIndex === index,
									options.nowMs,
									options.timeZone,
								),
							),
						),
					),
				),
			ListFooter(h, {
				shown: metrics.length,
				isCapped: !hasMore && metrics.length >= TABLE_MAX_LIMIT,
				noun: "metrics",
				hasMore,
				isLoading: options.isWaiting,
				onLoadMore: options.onLoadMore,
				align: "start",
				className: FOOTER_CLASS,
			}),
		)
}
