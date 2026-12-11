// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * A metric's page reads beside its catalog rows: the scoped attribute and resource keys, the scopes,
 * the chart's series, the breakdown bars, the exemplars (all, or one heatmap cell's), a histogram's
 * bucket counts, and the org's dashboards for the add-to-dashboard dialog (live).
 */
import { Query } from "effect/ui"
import { MetricDistributionRow, MetricExemplarRow } from "@maple/domain/http"
import {
	MetricsQueryDraftSchema,
	QUERY_BUILDER_METRIC_TYPES,
	QueryComparisonSchema,
} from "@maple/query-model"
import { LoadFailure } from "@maple/views/data/load-failure"
import { getMetricAttributeKeys, getMetricScopes } from "@maple/web-data/warehouse/metrics"
import { getMetricDistribution, getMetricExemplars } from "@maple/web-data/warehouse/metric-detail"
import { getQueryBuilderBreakdown } from "@maple/web-data/warehouse/query-builder-breakdown"
import { getQueryBuilderTimeseries } from "@maple/web-data/warehouse/query-builder-timeseries"
import { Array as Arr, Effect, Option, Schema, Stream } from "effect"
import { rowToDocument } from "../data/collections/dashboards"
import { pairedSeries } from "../pages/metrics/detail-derive"
import { liveRows, orgLiveQuery } from "./live"
import { MetricsTag } from "./metrics"
import { warehouseRead } from "./warehouse"

export const AttributeKeyRow = Schema.Struct({ attributeKey: Schema.String, usageCount: Schema.Number })
export type AttributeKeyRow = typeof AttributeKeyRow.Type

export const MetricScopeRow = Schema.Struct({
	name: Schema.String,
	version: Schema.String,
	count: Schema.Number,
})
export type MetricScopeRow = typeof MetricScopeRow.Type

export const TimeseriesRows = Schema.Array(
	Schema.Record(Schema.String, Schema.Union([Schema.String, Schema.Number, Schema.Boolean])),
)
export type TimeseriesRows = typeof TimeseriesRows.Type

/** The chart's rows, the row keys that are the previous window's, and why that window is missing. */
export const MetricTimeseries = Schema.Struct({
	rows: TimeseriesRows,
	previousSeries: Schema.Array(Schema.String),
	comparisonError: Schema.NullOr(Schema.String),
})
export type MetricTimeseries = typeof MetricTimeseries.Type

export const BreakdownRow = Schema.Struct({ name: Schema.String, value: Schema.Number })
export type BreakdownRow = typeof BreakdownRow.Type

/** A histogram's bucket counts and the time-bucket width they were counted at. */
export const MetricDistribution = Schema.Struct({
	rows: Schema.Array(MetricDistributionRow),
	bucketSeconds: Schema.Number,
})
export type MetricDistribution = typeof MetricDistribution.Type

const window = { startTime: Schema.String, endTime: Schema.String }

export const AttributeKeysArgs = Schema.Struct({
	orgId: Schema.String,
	...window,
	metricName: Schema.String,
	metricType: Schema.Literals(QUERY_BUILDER_METRIC_TYPES),
})
export type AttributeKeysArgs = typeof AttributeKeysArgs.Type

/** One query draft over the window. */
export const DraftArgs = Schema.Struct({ orgId: Schema.String, ...window, query: MetricsQueryDraftSchema })
export type DraftArgs = typeof DraftArgs.Type

/** The chart's draft, with the window before it when the page compares. */
export const TimeseriesArgs = Schema.Struct({
	...DraftArgs.fields,
	comparison: Schema.optional(QueryComparisonSchema),
})
export type TimeseriesArgs = typeof TimeseriesArgs.Type

/** The exemplars of the draft's scope, or of one heatmap cell when `cell` is set. */
export const ExemplarArgs = Schema.Struct({
	...DraftArgs.fields,
	cell: Schema.optional(
		Schema.Struct({
			bucket: Schema.String,
			lowerBound: Schema.NullOr(Schema.Number),
			upperBound: Schema.NullOr(Schema.Number),
		}),
	),
})
export type ExemplarArgs = typeof ExemplarArgs.Type

const dataOf = <A extends { readonly orgId: string }>({ orgId: _orgId, ...data }: A) => data

/** The metric's own attribute keys: the group-by and breakdown keys, and the metadata list. */
export class GetMetricAttributeKeys extends Query.Service<GetMetricAttributeKeys>()(
	"maple/GetMetricAttributeKeys",
	{
		args: AttributeKeysArgs,
		success: Schema.Array(AttributeKeyRow),
		error: LoadFailure,
		staleTime: "30 seconds",
		tags: [MetricsTag],
	},
) {
	static readonly layer = this.toLayer((args) =>
		warehouseRead(
			Effect.map(getMetricAttributeKeys({ data: dataOf(args) }), (response) => response.data),
		),
	)
}

/** The keys of the resources that emit the metric (`host.name`, `k8s.pod.name`): more group-by keys. */
export class GetMetricResourceKeys extends Query.Service<GetMetricResourceKeys>()(
	"maple/GetMetricResourceKeys",
	{
		args: AttributeKeysArgs,
		success: Schema.Array(AttributeKeyRow),
		error: LoadFailure,
		staleTime: "30 seconds",
		tags: [MetricsTag],
	},
) {
	static readonly layer = this.toLayer((args) =>
		warehouseRead(
			Effect.map(
				getMetricAttributeKeys({ data: { ...dataOf(args), scope: "resource" } }),
				(response) => response.data,
			),
		),
	)
}

/** The instrumentation scopes that emit the metric: each library's name and version. */
export class GetMetricScopes extends Query.Service<GetMetricScopes>()("maple/GetMetricScopes", {
	args: AttributeKeysArgs,
	success: Schema.Array(MetricScopeRow),
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [MetricsTag],
}) {
	static readonly layer = this.toLayer((args) => warehouseRead(getMetricScopes({ data: dataOf(args) })))
}

/**
 * A compared read never widens an empty window: the previous window is not widened either, so the
 * chart would set a day beside the hour before the one asked for.
 */
export const comparedRead = (comparison: TimeseriesArgs["comparison"]) =>
	Option.match(Option.fromNullishOr(comparison), {
		onNone: () => ({}),
		onSome: (compared) => ({ comparison: compared, strategy: { enableEmptyRangeFallback: false } }),
	})

/** The chart's series for the draft, the previous window's beside them when compared. */
export class GetMetricTimeseries extends Query.Service<GetMetricTimeseries>()("maple/GetMetricTimeseries", {
	args: TimeseriesArgs,
	success: MetricTimeseries,
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [MetricsTag],
}) {
	static readonly layer = this.toLayer(({ startTime, endTime, query, comparison }) =>
		warehouseRead(
			Effect.map(
				getQueryBuilderTimeseries({
					data: { startTime, endTime, queries: [{ ...query }], ...comparedRead(comparison) },
				}),
				(response) => pairedSeries(response.data, response.diagnostics.comparison),
			),
		),
	)
}

/** The breakdown bars: names stringified, values numbers, blank names dropped. */
export class GetMetricBreakdown extends Query.Service<GetMetricBreakdown>()("maple/GetMetricBreakdown", {
	args: DraftArgs,
	success: Schema.Array(BreakdownRow),
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [MetricsTag],
}) {
	static readonly layer = this.toLayer(({ startTime, endTime, query }) =>
		warehouseRead(
			Effect.map(
				getQueryBuilderBreakdown({ data: { startTime, endTime, queries: [{ ...query }] } }),
				(response) =>
					Arr.filter(
						Arr.map(response.data, (row) => ({
							name: String(row.name ?? ""),
							value: typeof row.value === "number" ? row.value : Number(row.value ?? 0),
						})),
						(row) => row.name.length > 0,
					),
			),
		),
	)
}

/** The traces behind the chart's values, highest per time bucket, or a heatmap cell's. */
export class GetMetricExemplars extends Query.Service<GetMetricExemplars>()("maple/GetMetricExemplars", {
	args: ExemplarArgs,
	success: Schema.Array(MetricExemplarRow),
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [MetricsTag],
}) {
	static readonly layer = this.toLayer((args) => warehouseRead(getMetricExemplars({ data: dataOf(args) })))
}

/** A histogram's bucket counts per time bucket. */
export class GetMetricDistribution extends Query.Service<GetMetricDistribution>()(
	"maple/GetMetricDistribution",
	{
		args: DraftArgs,
		success: MetricDistribution,
		error: LoadFailure,
		staleTime: "30 seconds",
		tags: [MetricsTag],
	},
) {
	static readonly layer = this.toLayer((args) =>
		warehouseRead(getMetricDistribution({ data: dataOf(args) })),
	)
}

export const DashboardChoice = Schema.Struct({
	id: Schema.String,
	name: Schema.String,
	widgetCount: Schema.Number,
})
export type DashboardChoice = typeof DashboardChoice.Type

/** The org's dashboards, newest edit first, as the add-to-dashboard dialog lists them. */
export class ReadDashboardChoices extends Query.StreamService<ReadDashboardChoices>()(
	"maple/ReadDashboardChoices",
	{ args: { orgId: Schema.String }, success: Schema.Array(DashboardChoice) },
) {
	static readonly layer = this.toLayer(
		orgLiveQuery(({ dashboards }) =>
			Stream.map(
				liveRows((q) => q.from({ d: dashboards }).orderBy(({ d }) => d.updated_at, "desc")),
				(rows): ReadonlyArray<DashboardChoice> =>
					Arr.flatMap(rows, (row) =>
						Option.toArray(
							Option.map(rowToDocument(row), (document) => ({
								id: document.id,
								name: document.name,
								widgetCount: document.widgets.length,
							})),
						),
					),
			),
		),
	)
}
