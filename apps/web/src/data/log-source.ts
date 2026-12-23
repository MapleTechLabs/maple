import { LogSource } from "@maple/views/logs/log-source"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { toVolumeBuckets } from "@maple/views/logs/log-volume"
import { getCustomChartTimeSeries } from "@maple/web-data/warehouse/custom-charts"
import { EVENT_NAME_ATTRIBUTE } from "@maple/views/logs/log-fidelity"
import {
	decodeLogsCursor,
	getLogAttributeKeys,
	getLogAttributeValues,
	getLogsFacets,
	listLogs,
} from "@maple/web-data/warehouse/logs"
import { getSpanHierarchy } from "@maple/web-data/warehouse/traces"
import {
	MapleApiV2Http,
	MapleInternalHttp,
	WarehouseExecutor,
} from "@maple/web-data/warehouse/warehouse-services"
import { Context, Effect, Layer, Array as Arr } from "effect"
import { listLogsInput, logsFacetsInput, logVolumeFilters } from "./log-explorer-reads"

// The log views' reads over the API, on the warehouse services. The dashboard has no Patterns
// mode yet, so `logPatterns` is left out.

export const LogSourceLive = Layer.effect(
	LogSource,
	Effect.gen(function* () {
		const executor = yield* WarehouseExecutor
		const internalHttp = yield* MapleInternalHttp
		const apiV2Http = yield* MapleApiV2Http
		const services = Context.make(WarehouseExecutor, executor).pipe(
			Context.add(MapleInternalHttp, internalHttp),
			Context.add(MapleApiV2Http, apiV2Http),
		)
		const run = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
			effect.pipe(Effect.mapError(toLoadFailure), Effect.provideContext(services))
		return LogSource.of({
			searchLogs: ({ filters, startTime, endTime, limit, cursor }) =>
				run(
					Effect.gen(function* () {
						const after = cursor === null ? {} : yield* decodeLogsCursor(cursor)
						const response = yield* listLogs({
							data: { ...listLogsInput(filters), startTime, endTime, limit, ...after },
						})
						return { logs: response.data, cursor: response.meta.cursor }
					}),
				),
			logFacets: ({ filters, startTime, endTime }) =>
				run(
					Effect.map(
						Effect.all(
							[
								getLogsFacets({ data: { ...logsFacetsInput(filters), startTime, endTime } }),
								// The names an hourly rollup already holds; a failure costs the Event section only.
								getLogAttributeValues({
									data: { attributeKey: EVENT_NAME_ATTRIBUTE, startTime, endTime },
								}).pipe(Effect.orElseSucceed(() => ({ data: [] }))),
							],
							{ concurrency: 2 },
						),
						([facets, eventNames]) => ({
							...facets.data,
							eventNames: Arr.map(eventNames.data, (row) => ({
								name: row.attributeValue,
								count: row.usageCount,
							})),
						}),
					),
				),
			logVolume: ({ filters, startTime, endTime, bucketSeconds }) =>
				run(
					Effect.map(
						getCustomChartTimeSeries({
							data: {
								source: "logs",
								metric: "count",
								groupBy: "severity",
								startTime,
								endTime,
								bucketSeconds,
								filters: logVolumeFilters(filters),
							},
						}),
						(response) => toVolumeBuckets(response.data),
					),
				),
			logAttributeKeys: (window) =>
				run(
					Effect.map(getLogAttributeKeys({ data: window }), (response) =>
						Arr.map(response.data, (row) => ({ name: row.attributeKey, count: row.usageCount })),
					),
				),
			listLogs: (request) =>
				listLogs({ data: request }).pipe(
					Effect.mapBoth({
						onSuccess: (response) => response.data,
						onFailure: toLoadFailure,
					}),
					Effect.provideContext(services),
				),
			traceSpans: ({ traceId, timestamp }) =>
				getSpanHierarchy({ data: { traceId, timestamp } }).pipe(
					Effect.mapBoth({
						onSuccess: (response) => ({
							traceStartTime: response.traceStartTime ?? null,
							spanNames: Arr.map(response.spans, (span) => ({
								spanId: span.spanId,
								spanName: span.spanName,
							})),
						}),
						onFailure: toLoadFailure,
					}),
					Effect.provideContext(services),
				),
		})
	}),
)
