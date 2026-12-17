// The service page's runtime card: which language runtime the service runs on, and the few
// runtime series it reports (`@maple/domain/runtime-metrics` holds the names and the rules).

import { Array as Arr, Effect, Number as Num, Option, Record as Rec, Schema } from "effect"
import { runtimeSeriesDraft } from "@maple/domain/runtime-metrics-query"
import { ServiceName, ServiceProcessRuntimesRequest } from "@maple/domain/http"
import { QueryEngineExecuteRequest } from "@maple/domain/query-engine"
import {
	type RuntimeId,
	type RuntimePanelSeries,
	type RuntimeSeriesUnit,
	reportsRuntimeMetric,
	runtimePanelSeries,
	serviceRuntimeIdentity,
} from "@maple/domain/runtime-metrics"
import { buildTimeseriesQuerySpec } from "@maple/query-client/query-builder"
import { resolveTimeseriesBucketSpec } from "@maple/query-client/query-set"
import { MapleInternalHttp } from "./warehouse-services"
import {
	WarehouseDateTimeString,
	decodeInput,
	executeQueryEngine,
	invalidWarehouseInput,
	runWarehouseQuery,
} from "./effect-utils"
import { listMetrics } from "./metrics"

const ServiceRuntimePanelInputSchema = Schema.Struct({
	serviceName: ServiceName,
	startTime: WarehouseDateTimeString,
	endTime: WarehouseDateTimeString,
})
export type GetServiceRuntimePanelInput = (typeof ServiceRuntimePanelInputSchema)["Encoded"]

export interface ServiceRuntimeSeriesPoint {
	readonly bucket: string
	readonly value: number
}

export interface ServiceRuntimeSeries {
	readonly id: string
	readonly label: string
	readonly hint: string
	readonly unit: RuntimeSeriesUnit
	/** How a bucket was reduced: it decides which figure the tile leads with. */
	readonly aggregation: RuntimePanelSeries["aggregation"]
	readonly metricName: string
	/** In the series' unit: an older name's nanoseconds arrive as seconds. */
	readonly points: ReadonlyArray<ServiceRuntimeSeriesPoint>
}

export interface ServiceRuntimePanel {
	readonly runtime: RuntimeId
	/** "" when the spans name no version, or more than one. */
	readonly version: string
	/**
	 * What the metric catalog lists for the service: `none` of the runtime's names, some but none
	 * the card reads a series from (`uncharted`), or one a series reads (`charted`), with or
	 * without points in the window.
	 */
	readonly reports: RuntimeReports
	/** Empty unless a charted name has a point in the window. */
	readonly series: ReadonlyArray<ServiceRuntimeSeries>
}

export type RuntimeReports = "none" | "uncharted" | "charted"

// The list has no filter for a set of names, so a service past this many may hide a runtime metric.
const METRIC_NAMES_LIMIT = 1000

const readSeries = Effect.fn("QueryEngine.getServiceRuntimeSeries")(function* (
	series: RuntimePanelSeries,
	input: typeof ServiceRuntimePanelInputSchema.Type,
) {
	const built = buildTimeseriesQuerySpec(runtimeSeriesDraft(series))
	if (built.query === null || built.query.kind !== "timeseries" || built.query.source !== "metrics") {
		return yield* invalidWarehouseInput("getServiceRuntimePanel", built.error ?? "Invalid runtime query")
	}
	// Set on the spec, not written into the where clause: a name the clause grammar cannot quote
	// would leave the query unscoped and read every service.
	const scoped = { ...built.query, filters: { ...built.query.filters, serviceName: input.serviceName } }
	const request = yield* decodeInput(
		QueryEngineExecuteRequest,
		{
			startTime: input.startTime,
			endTime: input.endTime,
			query: resolveTimeseriesBucketSpec(scoped, input.startTime, input.endTime),
		},
		"getServiceRuntimePanel.request",
	)
	const response = yield* executeQueryEngine("queryEngine.serviceRuntimeSeries", request)
	const rows = response.result.kind === "timeseries" ? response.result.data : []
	return {
		id: series.id,
		label: series.label,
		hint: series.hint,
		unit: series.unit,
		aggregation: series.aggregation,
		metricName: series.metricName,
		// Ungrouped, so each bucket holds the one series.
		points: Arr.flatMap(rows, (row) =>
			Option.match(Arr.head(Rec.values(row.series)), {
				onNone: () => [],
				onSome: (value) => [{ bucket: row.bucket, value: Num.multiply(value, series.scale) }],
			}),
		),
	} satisfies ServiceRuntimeSeries
})

/**
 * Null for a service whose runtime is unknown or has no metrics to chart, and for one whose metric
 * list came back full without a name the card reads: the page shows no card.
 */
export const getServiceRuntimePanel = Effect.fn("QueryEngine.getServiceRuntimePanel")(function* ({
	data,
}: {
	data: GetServiceRuntimePanelInput
}) {
	const input = yield* decodeInput(ServiceRuntimePanelInputSchema, data, "getServiceRuntimePanel")
	const window = { startTime: input.startTime, endTime: input.endTime }

	const [reported, metrics] = yield* Effect.all(
		[
			runWarehouseQuery("serviceProcessRuntimes", () =>
				Effect.flatMap(MapleInternalHttp, (client) =>
					client.queryEngine.serviceProcessRuntimes({
						payload: new ServiceProcessRuntimesRequest({
							...window,
							serviceName: input.serviceName,
						}),
					}),
				),
			),
			listMetrics({ data: { ...window, service: input.serviceName, limit: METRIC_NAMES_LIMIT } }),
		],
		{ concurrency: 2 },
	)

	const names = Arr.map(metrics.data, (metric) => metric.metricName)
	const identity = serviceRuntimeIdentity(reported.data, names)
	if (identity === null) return null

	// One request each, sent in the same tick: the executor batches them into one round trip.
	const candidates = runtimePanelSeries(identity.runtime, metrics.data)
	// A full list may have cut the names the card reads: it cannot say the service sends none.
	if (candidates.length === 0 && metrics.data.length >= METRIC_NAMES_LIMIT) return null
	const reports: RuntimeReports =
		candidates.length > 0
			? "charted"
			: reportsRuntimeMetric(identity.runtime, names)
				? "uncharted"
				: "none"
	const series = yield* Effect.forEach(candidates, (candidate) => readSeries(candidate, input), {
		concurrency: "unbounded",
	})
	const panel: ServiceRuntimePanel = {
		...identity,
		reports,
		// A name the catalog lists but whose points fall outside the window draws nothing.
		series: Arr.filter(series, (entry) => entry.points.length > 0),
	}
	return panel
})
