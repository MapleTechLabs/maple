// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The widget editor's reads: the live board it edits, and one preview request's answer. */
import { DashboardDocument } from "@maple/domain/http"
import { DashboardVariableSchema } from "@maple/widgets/dashboard"
import { QUERY_BUILDER_METRIC_TYPES } from "@maple/query-model"
import type { WarehouseServices } from "@maple/web-data/warehouse/warehouse-services"
import { LoadFailure } from "@maple/views/data/load-failure"
import { Query } from "effect/ui"
import { Array as Arr, Effect, Option, Record as Rec, Schema } from "effect"
import { documentStream } from "../data/collections/document-stream"
import { fetchVariableOptions } from "../pages/dashboards/model/kit/variables"
import { fetchWidgetData, toWidgetFailure, WidgetFailure } from "../pages/dashboards/model/kit/widget-data"
import { metricValueOf, readMetricKeys, readMetricUnit } from "../kit/query-builder/metric-options"
import { MetricKeysSchema } from "../kit/query-builder/metrics-body"
import { fetchSuggestions, Suggestion, SUGGESTION_LOOKUPS } from "../pages/dashboards/widget/suggestions"
import { warehouseRead } from "./warehouse"

/** The board's row, decoded, as it changes; `null` when the org has no such board. */
export class LiveWidgetBoard extends Query.StreamService<LiveWidgetBoard>()("maple/LiveWidgetBoard", {
	args: { orgId: Schema.String, dashboardId: Schema.String },
	success: Schema.NullOr(DashboardDocument),
}) {
	static readonly layer = this.toLayer(({ orgId, dashboardId }) =>
		documentStream(orgId, dashboardId, (document) => Option.getOrNull(document)),
	)
}

/** One preview request's rows, by the planned request (`WidgetGate`'s `request`). */
export class ReadWidgetPreview extends Query.Service<ReadWidgetPreview>()("maple/ReadWidgetPreview", {
	args: {
		key: Schema.String,
		endpoint: Schema.String,
		params: Schema.Record(Schema.String, Schema.Unknown),
	},
	success: Schema.Unknown,
	error: WidgetFailure,
	staleTime: "1 minute",
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			Effect.context<WarehouseServices>(),
			(context) =>
				({ endpoint, params }) =>
					fetchWidgetData(endpoint, params).pipe(
						Effect.mapError(toWidgetFailure),
						Effect.provideContext(context),
					),
		),
	)
}

const MetricRef = Schema.Struct({
	metricName: Schema.String,
	metricType: Schema.Literals(QUERY_BUILDER_METRIC_TYPES),
})

/** Each picked metric's own keys (`name::type`), the "by" choices; a failed read is left out. */
export class ReadWidgetMetricKeys extends Query.Service<ReadWidgetMetricKeys>()(
	"maple/ReadWidgetMetricKeys",
	{
		args: { orgId: Schema.String, metrics: Schema.Array(MetricRef) },
		success: Schema.Record(Schema.String, MetricKeysSchema),
		staleTime: "5 minutes",
	},
) {
	static readonly layer = this.toLayer(({ metrics }) =>
		Effect.map(
			Effect.forEach(
				metrics,
				(metric) =>
					Effect.option(
						Effect.map(
							warehouseRead(readMetricKeys(metric)),
							(keys) => [metricValueOf(metric), keys] as const,
						),
					),
				{ concurrency: "unbounded" },
			),
			(entries) => Rec.fromEntries(Arr.getSomes(entries)),
		),
	)
}

/**
 * Each picked metric's declared OTel unit (`name::type`); one that reports none is left out. A
 * failed read fails the query: cached as "no unit" it would save a guess for five minutes.
 */
export class ReadWidgetMetricUnits extends Query.Service<ReadWidgetMetricUnits>()(
	"maple/ReadWidgetMetricUnits",
	{
		args: { orgId: Schema.String, metrics: Schema.Array(MetricRef) },
		success: Schema.Record(Schema.String, Schema.String),
		error: LoadFailure,
		staleTime: "5 minutes",
	},
) {
	static readonly layer = this.toLayer(({ metrics }) =>
		Effect.map(
			Effect.forEach(
				// Queries that share a metric read it once.
				Arr.dedupeWith(metrics, (metric, other) => metricValueOf(metric) === metricValueOf(other)),
				(metric) =>
					Effect.map(warehouseRead(readMetricUnit(metric)), (unit) =>
						Option.map(unit, (declared) => [metricValueOf(metric), declared] as const),
					),
				{ concurrency: "unbounded" },
			),
			(entries) => Rec.fromEntries(Arr.getSomes(entries)),
		),
	)
}

const OptionsRequest = Schema.Struct({
	name: Schema.String,
	key: Schema.String,
	variable: DashboardVariableSchema,
	window: Schema.Struct({ startTime: Schema.String, endTime: Schema.String }),
})

/** The board's query variables' option lists over the preview's window, by name, each settled. */
export class ReadWidgetVariableOptions extends Query.Service<ReadWidgetVariableOptions>()(
	"maple/ReadWidgetVariableOptions",
	{
		args: { requests: Schema.Array(OptionsRequest) },
		success: Schema.Record(
			Schema.String,
			Schema.Struct({
				key: Schema.String,
				result: Schema.Result(Schema.Array(Schema.String), WidgetFailure),
			}),
		),
		staleTime: "1 minute",
	},
) {
	static readonly layer = this.toLayer(
		Effect.map(
			Effect.context<WarehouseServices>(),
			(context) =>
				({ requests }) =>
					Effect.map(
						Effect.forEach(
							requests,
							({ name, key, variable, window }) =>
								fetchVariableOptions(variable, window).pipe(
									Effect.mapError(toWidgetFailure),
									Effect.result,
									Effect.map((result) => [name, { key, result }] as const),
								),
							{ concurrency: "unbounded" },
						),
						Rec.fromEntries,
					).pipe(Effect.provideContext(context)),
		),
	)
}

/** The funnel and paths panels' event names, page paths and facets over the window; a failed one is empty. */
export class ReadWidgetSuggestions extends Query.Service<ReadWidgetSuggestions>()(
	"maple/ReadWidgetSuggestions",
	{
		args: {
			orgId: Schema.String,
			window: Schema.Struct({ startTime: Schema.String, endTime: Schema.String }),
		},
		success: Schema.Record(Schema.String, Schema.Array(Suggestion)),
		staleTime: "5 minutes",
	},
) {
	static readonly layer = this.toLayer(({ window }) =>
		Effect.map(
			Effect.forEach(
				SUGGESTION_LOOKUPS,
				(lookup) =>
					warehouseRead(fetchSuggestions(lookup, window)).pipe(
						Effect.map((rows) => [lookup, rows] as const),
						Effect.orElseSucceed(() => [lookup, []] as const),
					),
				{ concurrency: "unbounded" },
			),
			Rec.fromEntries,
		),
	)
}
