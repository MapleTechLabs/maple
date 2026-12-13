import {
	QueryEngineExecuteResponse,
	type ProductEventsTimeseriesQuery,
	type ProductEventsBreakdownQuery,
	type ProductEventsListQuery,
} from "@maple/domain/query-engine"
import { Array as Arr, DateTime, Effect } from "effect"
import {
	productEventsBreakdown,
	productEventsList,
	productEventsTimeseries,
	toProductEventsTimeseriesInput,
} from "../registry/product-events"
import type { QueryContext, QueryTenant } from "./ports"
import { runQueryDefinition } from "./query-definition-runner"
import { type BucketFillOptions, groupTimeSeriesRows } from "./timeseries"
import { annotateWarehouseError } from "./warehouse"

export const executeProductEventsTimeseries = Effect.fnUntraced(function* <T extends QueryTenant>(
	{ warehouse, tenant, request }: QueryContext<T>,
	query: ProductEventsTimeseriesQuery,
	fillOptions: BucketFillOptions,
) {
	const { bucketSeconds } = fillOptions
	const rows = yield* annotateWarehouseError(
		runQueryDefinition(
			warehouse,
			productEventsTimeseries,
			tenant,
			toProductEventsTimeseriesInput(request.startTime, request.endTime, query, bucketSeconds),
		),
		productEventsTimeseries.id,
	)

	return new QueryEngineExecuteResponse({
		result: {
			kind: "timeseries",
			source: "product_events",
			data: groupTimeSeriesRows(rows, (row) => row.value, fillOptions),
		},
	})
})

export const executeProductEventsBreakdown = Effect.fnUntraced(function* <T extends QueryTenant>(
	{ warehouse, tenant, request }: QueryContext<T>,
	query: ProductEventsBreakdownQuery,
) {
	const rows = yield* annotateWarehouseError(
		runQueryDefinition(warehouse, productEventsBreakdown, tenant, {
			startTime: request.startTime,
			endTime: request.endTime,
			query,
		}),
		productEventsBreakdown.id,
	)

	return new QueryEngineExecuteResponse({
		result: {
			kind: "breakdown",
			source: "product_events",
			data: Arr.map(rows, (row) => ({ name: row.name, value: row.value })),
		},
	})
})

export const executeProductEventsList = Effect.fnUntraced(function* <T extends QueryTenant>(
	{ warehouse, tenant, request }: QueryContext<T>,
	query: ProductEventsListQuery,
) {
	const rows = yield* annotateWarehouseError(
		runQueryDefinition(warehouse, productEventsList, tenant, {
			startTime: request.startTime,
			endTime: request.endTime,
			query,
		}),
		productEventsList.id,
	)

	return new QueryEngineExecuteResponse({
		result: {
			kind: "list",
			source: "product_events",
			data: Arr.map(rows, (row) => ({
				timestamp: DateTime.formatIso(row.timestamp),
				eventName: row.eventName,
				kind: row.kind,
				source: row.source,
				host: row.host,
				pagePath: row.pagePath,
				url: row.url,
				serviceName: row.serviceName,
				userId: row.userId,
				groupId: row.groupId,
				visitorId: row.visitorId,
				sessionId: row.sessionId,
				traceId: row.traceId,
				spanId: row.spanId,
				attributes: row.attributes ?? {},
			})),
		},
	})
})
