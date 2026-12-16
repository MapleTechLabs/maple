// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Postgres row: connections against the limit, transactions per second, slowest statements. */
import { Mount } from "effect/ui"
import type { Html } from "effect/ui/html"
import type { SupabaseProjectInsights } from "@maple/domain/http"
import { formatLatency, formatNumber, formatPercent } from "@maple/ui/lib/format"
import { cn } from "@maple/ui/lib/utils"
import type * as Chart from "@maple/views/charts/chart"
import type { ThemeColors } from "@maple/views/charts/theme-colors"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { ChartLoading } from "@maple/views/kit/ChartState"
import { InfraMetricChart, infraMetricSpec } from "@maple/views/kit/charts/InfraMetricChart"
import {
	LINKED_CURSOR_STYLE,
	LINKED_ZOOM_CLASS,
	type LinkedCursorMessage,
	MountLinkedZoom,
} from "@maple/views/kit/charts/LinkedCursor"
import { Panel, PanelHeader } from "@maple/views/kit/Panel"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { styleText } from "@maple/views/kit/style-text"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr, Option } from "effect"
import type { AsyncResult } from "effect/reactivity"
import { type MetricChart, metricChartRows } from "../model/kit/metric-charts"
import type { SupabaseProjectTimeseriesRow } from "../model/supabase/model"
import { CONNECTIONS_CHART, TRANSACTIONS_CHART } from "./charts"
import { queryShares, rollbackShare } from "./derive"
import { CHART_HEIGHT, ChartCard, ChartCardMessage } from "../../../kit/ChartCard"
import { RelativeTime } from "../../../kit/RelativeTime"
import { valueOf } from "../../infra/kit/results"
import { PanelEmpty, PanelMeta, ResultBody } from "../supabase-kit/parts"

type Row = SupabaseProjectTimeseriesRow
type Clock = Readonly<{ nowMs: number; timeZone: string }>

export type PostgresRowOptions<M> = Readonly<{
	timeseries: AsyncResult.AsyncResult<ReadonlyArray<Row>, LoadFailure>
	insights: AsyncResult.AsyncResult<SupabaseProjectInsights, LoadFailure>
	/** `null` until the chart library and the theme colours are in. */
	theme: ThemeColors | null
	charts: Readonly<Record<string, Chart.Model>>
	initChart: Chart.Model
	onChart: (chartId: string, message: Chart.Message) => M
	onLinkedCursor: (message: LinkedCursorMessage) => M
	/** Postgres' `max_connections`, from the strip. */
	limit: number | null
	clock: Clock
	onRetryTimeseries: M
	onRetryInsights: M
}>

const MetricPlot = <M>(
	h: Html.H<M>,
	options: PostgresRowOptions<M>,
	chart: MetricChart<Row>,
	rows: ReadonlyArray<Row>,
	theme: ThemeColors,
) =>
	InfraMetricChart(h, {
		model: options.charts[chart.id] ?? options.initChart,
		onMessage: (message) => options.onChart(chart.id, message),
		chartId: `supabase-${chart.id}`,
		linkedChartId: `supabase-${chart.id}`,
		height: CHART_HEIGHT,
		spec: infraMetricSpec({
			rows: metricChartRows(chart, rows),
			unit: chart.unit,
			xDomain: Arr.map(rows, (row) => row.bucket),
			seriesColors: { Limit: "--severity-warn" },
			theme,
			timeZone: options.clock.timeZone,
			gradientPrefix: `supabase-${chart.id}`,
		}),
	})

/** A chart card over the timeseries: loading until the runtime and theme are in, then the plot. */
const MetricCard = <M>(
	h: Html.H<M>,
	options: PostgresRowOptions<M>,
	card: Readonly<{ title: string; scope: string | undefined; chart: MetricChart<Row> }>,
) => {
	const theme = options.theme
	return ChartCard(
		h,
		{
			title: card.title,
			scope: Option.getOrUndefined(
				Option.map(Option.fromUndefinedOr(card.scope), (scope) => PanelMeta(h, scope)),
			),
		},
		[
			h.div.class("px-3 pb-3").children(
				ResultBody(h, options.timeseries, {
					rows: 4,
					failureTitle: "Couldn't load project metrics",
					onRetry: options.onRetryTimeseries,
					render: (rows) =>
						rows.length === 0
							? ChartCardMessage(h, "No metrics in this window")
							: theme === null
								? ChartLoading(h, { variant: "line", height: CHART_HEIGHT })
								: MetricPlot(h, options, card.chart, rows, theme),
				}),
			),
		],
	)
}

const QueriesBody = <M>(h: Html.H<M>, insights: SupabaseProjectInsights, clock: Clock) => {
	const checked =
		insights.queriesCheckedAt === null
			? []
			: [
					h.p.class("px-4 pt-2 text-2xs text-muted-foreground").children(
						RelativeTime(h, {
							value: insights.queriesCheckedAt,
							...clock,
							prefix: "checked",
						}),
					),
				]
	const failed =
		insights.queriesError === null
			? []
			: [
					h.p
						.attrs({
							class: "line-clamp-2 px-4 pt-2 text-2xs text-severity-error [overflow-wrap:anywhere]",
							title: insights.queriesError,
						})
						.children(`Last check failed: ${insights.queriesError}`),
				]
	if (insights.topQueries.length === 0)
		return h.div.children(
			...failed,
			PanelEmpty(h, [
				insights.queriesCheckedAt === null
					? "Maple reads pg_stat_statements every 15 minutes; the first read has not run yet."
					: "No statements recorded yet",
			]),
		)
	const shares = queryShares(insights.topQueries)
	return h.div.children(
		...failed,
		...checked,
		h.ul.attr("aria-label", "Slowest queries").children(
			...Arr.map(insights.topQueries.slice(0, 5), (query, index) =>
				HStack(h, {
					gap: "3",
					align: "start",
					as: "li",
					className: "border-t border-border-subtle px-4 py-2.5 first:border-t-0",
				})
					.key(query.queryId)
					.children(
						VStack(h, { gap: "1", shrink: true, grow: true }).children(
							h.code
								.attrs({
									class: "line-clamp-1 font-mono text-2xs text-foreground",
									title: query.query,
								})
								.children(query.query),
							Typography(h, { size: "2xs", tone: "muted", mono: true }).children(
								`${formatNumber(query.calls)} calls · ${formatLatency(query.meanExecMs)} mean`,
							),
						),
						Typography(h, {
							size: "2xs",
							tone: "foreground",
							numeric: true,
							className: "shrink-0",
						}).children(formatPercent(shares[index] ?? 0)),
					),
			),
		),
	)
}

export const PostgresRow = <M>(h: Html.H<M>, options: PostgresRowOptions<M>) => {
	const rollback = rollbackShare(valueOf(options.timeseries) ?? [])
	return h.div
		.attrs({
			class: cn("grid grid-cols-1 gap-4 lg:grid-cols-3", LINKED_ZOOM_CLASS),
			style: styleText(LINKED_CURSOR_STYLE),
		})
		.onMount(
			MountLinkedZoom({ timeZone: options.clock.timeZone }).pipe(Mount.map(options.onLinkedCursor)),
		)
		.children(
			MetricCard(h, options, {
				title: "Connections",
				scope: options.limit === null ? undefined : `limit ${options.limit}`,
				chart: CONNECTIONS_CHART,
			}),
			MetricCard(h, options, {
				title: "Transactions / s",
				scope: rollback === null ? undefined : `rollback ${formatPercent(rollback)}`,
				chart: TRANSACTIONS_CHART,
			}),
			Panel(h).children(
				PanelHeader(h, {
					title: "Slowest queries",
					description: "By total time · pg_stat_statements",
				}),
				ResultBody(h, options.insights, {
					rows: 4,
					failureTitle: "Couldn't load the slowest queries",
					onRetry: options.onRetryInsights,
					render: (insights) => QueriesBody(h, insights, options.clock),
				}),
			),
		)
}
