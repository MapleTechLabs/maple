// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The metrics explorer's reads: the resolved window, the catalog and table list, the type counts and
 * the grid's sparklines. Each warehouse read goes through `ReadCache` under the key the Foldkit
 * metrics page built, so a hovered link warms it.
 */
import { Query } from "@effect/ui"
import { QUERY_BUILDER_METRIC_TYPES } from "@maple/query-model"
import { LoadFailure } from "@maple/views/data/load-failure"
import { getMetricSparklines, getMetricsSummary, listMetrics } from "@maple/web-data/warehouse/metrics"
import { Clock, Effect, Schema } from "effect"
import { IdleTtl } from "../../data/idle-ttl"
import { resolveWindow, TimeWindow } from "../../data/time-range"
import { MetricRow } from "../../page/metrics/shared"
import { cachedRead } from "./define"
import { warehouseRead } from "./warehouse"

/** Every metrics read; Try again and Reload invalidate it. */
export const MetricsTag = Query.Tag("metrics")

/** The page's window resolved against the clock, and the clock it was read at. */
export const MetricsWindow = Schema.Struct({ window: TimeWindow, nowMs: Schema.Number })
export type MetricsWindow = typeof MetricsWindow.Type

/**
 * The window the URL's range names. A clock read, not a fetch: a new range, zone or Reload reads
 * it again; the first read snaps to the minute, a Reload reads up to now.
 */
export class ResolveMetricsWindow extends Query.Service<ResolveMetricsWindow>()(
	"maple/ResolveMetricsWindow",
	{
		args: {
			startTime: Schema.optional(Schema.String),
			endTime: Schema.optional(Schema.String),
			preset: Schema.String,
			timeZone: Schema.String,
			refreshVersion: Schema.Number,
		},
		success: MetricsWindow,
		staleTime: "Infinity",
	},
) {
	static readonly layer = this.toLayer(({ startTime, endTime, preset, timeZone, refreshVersion }) =>
		Effect.map(Clock.currentTimeMillis, (nowMs) => ({
			window: resolveWindow(
				{ startTime, endTime, preset, snap: refreshVersion === 0, timeZone },
				nowMs,
			),
			nowMs,
		})),
	)
}

const MetricType = Schema.Literals(QUERY_BUILDER_METRIC_TYPES)

/** The request's inputs, as the request key spells them: everything but the org. */
const dataOf = <A extends { readonly orgId: string }>({ orgId: _orgId, ...data }: A) => data

export const ListMetricsArgs = Schema.Struct({
	orgId: Schema.String,
	search: Schema.optional(Schema.String),
	metricType: Schema.optional(MetricType),
	limit: Schema.Number,
	startTime: Schema.String,
	endTime: Schema.String,
})
export type ListMetricsArgs = typeof ListMetricsArgs.Type

export const MetricsCatalog = Schema.Array(MetricRow)
export type MetricsCatalog = typeof MetricsCatalog.Type

export const metricsListRead = cachedRead({
	operation: "listMetrics",
	idleTtlMs: IdleTtl.listMetrics,
	schema: MetricsCatalog,
	orgId: (args: ListMetricsArgs) => args.orgId,
	input: (args: ListMetricsArgs) => ({ data: dataOf(args) }),
	load: (args: ListMetricsArgs) =>
		warehouseRead(Effect.map(listMetrics({ data: dataOf(args) }), (response) => response.data)),
})

/** The grid's catalog (limit 500) and the table's list (one row past its page). */
export class ListMetrics extends Query.Service<ListMetrics>()("maple/ListMetrics", {
	args: ListMetricsArgs,
	success: MetricsCatalog,
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [MetricsTag],
}) {
	static readonly layer = this.toLayer(metricsListRead.fetcher)
}

export const MetricsSummaryRow = Schema.Struct({
	metricType: Schema.String,
	metricCount: Schema.Number,
	dataPointCount: Schema.Number,
})
export type MetricsSummaryRow = typeof MetricsSummaryRow.Type

export const SummaryArgs = Schema.Struct({
	orgId: Schema.String,
	startTime: Schema.String,
	endTime: Schema.String,
})
export type SummaryArgs = typeof SummaryArgs.Type

const MetricsSummary = Schema.Array(MetricsSummaryRow)

export const metricsSummaryRead = cachedRead({
	operation: "getMetricsSummary",
	idleTtlMs: IdleTtl.metricsSummary,
	schema: MetricsSummary,
	orgId: (args: SummaryArgs) => args.orgId,
	input: (args: SummaryArgs) => ({ data: dataOf(args) }),
	load: (args: SummaryArgs) =>
		warehouseRead(Effect.map(getMetricsSummary({ data: dataOf(args) }), (response) => response.data)),
})

/** The type filter's counts. */
export class GetMetricsSummary extends Query.Service<GetMetricsSummary>()("maple/GetMetricsSummary", {
	args: SummaryArgs,
	success: MetricsSummary,
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [MetricsTag],
}) {
	static readonly layer = this.toLayer(metricsSummaryRead.fetcher)
}

export const SparklinePoint = Schema.Struct({
	bucket: Schema.String,
	avgValue: Schema.Number,
	sumValue: Schema.Number,
	dataPointCount: Schema.Number,
})
export type SparklinePoint = typeof SparklinePoint.Type

export const SparklineSeries = Schema.Array(
	Schema.Struct({ metricName: Schema.String, points: Schema.Array(SparklinePoint) }),
)
export type SparklineSeries = typeof SparklineSeries.Type

export const SparklinesArgs = Schema.Struct({
	orgId: Schema.String,
	metricType: MetricType,
	metricNames: Schema.Array(Schema.String),
	startTime: Schema.String,
	endTime: Schema.String,
})
export type SparklinesArgs = typeof SparklinesArgs.Type

export const metricSparklinesRead = cachedRead({
	operation: "getMetricSparklines",
	idleTtlMs: IdleTtl.metricSparklines,
	schema: SparklineSeries,
	orgId: (args: SparklinesArgs) => args.orgId,
	input: (args: SparklinesArgs) => ({ data: dataOf(args) }),
	load: (args: SparklinesArgs) =>
		warehouseRead(Effect.map(getMetricSparklines({ data: dataOf(args) }), (response) => response.data)),
})

/** One grid page's sparklines for one metric type: points by metric name. */
export class GetMetricSparklines extends Query.Service<GetMetricSparklines>()("maple/GetMetricSparklines", {
	args: SparklinesArgs,
	success: SparklineSeries,
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [MetricsTag],
}) {
	static readonly layer = this.toLayer(metricSparklinesRead.fetcher)
}
