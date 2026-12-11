// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The database's absolute figures and workload, as the PlanetScale dashboard shows them: a storage
 * rail (used / total / free GB, WAL) over the newest bucket, then the workload and resource charts.
 */
import type { Html } from "effect/ui/html"
import { EMPTY_VALUE, formatPercent, formatStorageBytes } from "@maple/ui/lib/format"
import type * as Chart from "@maple/views/charts/chart"
import type { ThemeColors } from "@maple/views/charts/theme-colors"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Option } from "effect"
import { AsyncResult } from "effect/reactivity"
import type { TimeseriesRow } from "../model/planetscale/data"
import { type MetricChart, MetricChartCards, MetricChartsLoading } from "../../../kit/MetricChartCards"
import { SectionHeading } from "../../../kit/SectionHeading"
import { StatRail, StatRailItem } from "../../../kit/StatRail"

/** Ids are the card titles and the keys of the chart models. */
export const USAGE_CHARTS: ReadonlyArray<MetricChart<TimeseriesRow>> = [
	{
		id: "Storage used",
		unit: "storage_bytes",
		series: [
			["Used", (row) => row.storageUsedBytes],
			["WAL", (row) => row.walBytes],
		],
	},
	{
		id: "Queries",
		unit: "rate",
		series: [
			["Queries", (row) => row.queries],
			["Errors", (row) => row.queryErrors],
		],
	},
	{
		id: "Query latency",
		unit: "milliseconds",
		series: [
			["p50", (row) => row.latencyP50Ms],
			["p95", (row) => row.latencyP95Ms],
			["p99", (row) => row.latencyP99Ms],
		],
	},
	{
		id: "Rows",
		unit: "rate",
		series: [
			["Read", (row) => row.rowsRead],
			["Written", (row) => row.rowsWritten],
		],
	},
	{ id: "IOPS", unit: "rate", series: [["IOPS", (row) => row.iops]] },
	{
		id: "Memory",
		unit: "bytes",
		series: [
			["RSS", (row) => row.memRssBytes],
			["Page cache", (row) => row.memCacheBytes],
		],
	},
]

/** The newest bucket that carries the field, so a still-filling last bucket can't blank the rail. */
const latest = (rows: ReadonlyArray<TimeseriesRow>, pick: (row: TimeseriesRow) => number | null) =>
	Option.getOrNull(Arr.findLast(Arr.map(rows, pick), (value): value is number => value !== null))

/** Used, total and free bytes and the WAL size, in decimal GB as PlanetScale bills and shows them. */
export const StorageRail = <M>(h: Html.H<M>, rows: ReadonlyArray<TimeseriesRow>) => {
	const capacity = latest(rows, (row) => row.storageCapacityBytes)
	const used = latest(rows, (row) => row.storageUsedBytes)
	const wal = latest(rows, (row) => row.walBytes)
	if (capacity === null && used === null && wal === null) return null
	return StatRail(h, { columns: 4 }).children(
		StatRailItem(h, {
			compact: true,
			eyebrow: "Storage used",
			value: used === null ? EMPTY_VALUE : formatStorageBytes(used),
			subline:
				used !== null && capacity !== null && capacity > 0
					? `${formatPercent(used / capacity)} of ${formatStorageBytes(capacity)}`
					: undefined,
		}),
		StatRailItem(h, {
			compact: true,
			eyebrow: "Volume size",
			value: capacity === null ? EMPTY_VALUE : formatStorageBytes(capacity),
		}),
		StatRailItem(h, {
			compact: true,
			eyebrow: "Free",
			value:
				used === null || capacity === null
					? EMPTY_VALUE
					: formatStorageBytes(Math.max(capacity - used, 0)),
		}),
		StatRailItem(h, {
			compact: true,
			eyebrow: "WAL",
			eyebrowTooltip: "Write-ahead log on disk; it counts toward storage used.",
			value: wal === null ? EMPTY_VALUE : formatStorageBytes(wal),
		}),
	)
}

export type UsageOptions<M> = Readonly<{
	timeseries: AsyncResult.AsyncResult<ReadonlyArray<TimeseriesRow>, LoadFailure>
	theme: ThemeColors | null
	charts: Readonly<Record<string, Chart.Model>>
	initChart: Chart.Model
	onChart: (chartId: string, message: Chart.Message) => M
	timeZone: string
}>

/** The storage rail and the workload charts; failures show in the gauges section above. */
export const UsageSection = <M>(h: Html.H<M>, options: UsageOptions<M>) => {
	const theme = options.theme
	const heading = SectionHeading(h, { title: "Usage and workload" })
	const body = (rows: ReadonlyArray<TimeseriesRow>, isWaiting: boolean) =>
		h.div.class("space-y-4").children(
			StorageRail(h, rows),
			theme === null
				? MetricChartsLoading(h, USAGE_CHARTS.length)
				: MetricChartCards(h, {
						idPrefix: "planetscale-usage",
						linkedChartId: "planetscale-usage",
						charts: USAGE_CHARTS,
						buckets: rows,
						models: options.charts,
						initChart: options.initChart,
						onChart: options.onChart,
						theme,
						timeZone: options.timeZone,
						isWaiting,
						gaps: true,
					}),
		)
	return AsyncResult.matchWithError(options.timeseries, {
		onInitial: () => [heading, MetricChartsLoading(h, USAGE_CHARTS.length)],
		onError: () => null,
		onDefect: () => null,
		onSuccess: ({ value, waiting }) => [heading, body(value, waiting)],
	})
}
