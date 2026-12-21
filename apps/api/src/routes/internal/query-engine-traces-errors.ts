// BOUNDARY: This module owns unparsed external values and narrows them before domain use.
import {
	CurrentTenant,
	ErrorDetailTracesResponse,
	ErrorRateByServiceResponse,
	ErrorsByTypeResponse,
	ErrorsSparkResponse,
	ErrorsSummaryResponse,
	GetLogResponse,
	ListLogsResponse,
	ListMetricsResponse,
	MetricDistributionResponse,
	MetricExemplarsResponse,
	MetricsSummaryResponse,
	ProfileSampleTypesResponse,
	ProfileStacksResponse,
	SPAN_LINKED_FROM_LIMIT,
	SpanDetailResponse,
	SpanHierarchyResponse,
	SpanLinkedFromResponse,
	SpanName,
	StatusCode,
	TraceSpanEventsResponse,
	type ProfileSampleTypesRequest,
	type ProfileStacksRequest,
	type SpanDetailRequest,
	type SpanHierarchyRequest,
	type SpanLinkedFromRequest,
	type TraceSpanEventsRequest,
} from "@maple/domain/http"
import { DateTime, Effect, Option, Schema, Array as Arr } from "effect"
import {
	isMissingLogFidelityColumns,
	isMissingMetricCatalogTemporalities,
	isMissingSpanFidelityColumns,
	isMissingSpanLinks,
} from "@maple/backend-core/warehouse/missing-table"
import { parseSpanDetailFields, parseSpanEvents } from "@maple/query-engine"
import { Queries } from "@maple/backend-core/queries/registry"
import { type makeDashboardReads, makeRollupFallback } from "@maple/backend-core/queries/dashboard-reads"
import type { makeProfileReads } from "@maple/backend-core/queries/profile-reads"
import { decodeServiceName, decodeSpanId, decodeTraceId } from "../warehouse-ids"
import { makeServeRows, serveData } from "./serve-rows"

const withMetricTemporalityFallback = makeRollupFallback(
	isMissingMetricCatalogTemporalities,
	"metric_catalog has no Temporalities column on this cluster; listing metrics without their temporality. Apply ClickHouse schema to restore it.",
)

const withSpanFidelityFallback = makeRollupFallback(
	isMissingSpanFidelityColumns,
	"traces predates its flags and dropped-count columns on this cluster; the span reads them as unknown. Apply ClickHouse schema to restore them.",
)

const withLogFidelityFallback = makeRollupFallback(
	isMissingLogFidelityColumns,
	"logs predates its observed time, event name and dropped-count columns on this cluster; the log reads its event name from the attribute and the rest as unknown. Apply ClickHouse schema to restore them.",
)

const decodeSpanName = Schema.decodeUnknownSync(SpanName)

// Warehouse stores span status in Title Case (Ok/Error/Unset). Coerce any
// unexpected/empty value to "Unset" rather than throwing during response build.
const decodeStatusCodeOption = Schema.decodeUnknownOption(StatusCode)
const coerceStatusCode = (value: string): StatusCode =>
	Option.getOrElse(decodeStatusCodeOption(value), () => "Unset" as const)

export const makeTracesErrorsHandlers = ({
	reads,
	profiles,
}: {
	readonly reads: ReturnType<typeof makeDashboardReads>
	readonly profiles: ReturnType<typeof makeProfileReads>
}) => {
	const { runQuery, runQueryFirst } = reads
	const serve = makeServeRows(runQuery, runQueryFirst)

	return {
		spanHierarchy: ({ payload }: { readonly payload: SpanHierarchyRequest }) =>
			Effect.gen(function* () {
				const tenant = yield* CurrentTenant.Context
				const { rows, truncated, totalSpanCount } = yield* reads.spanHierarchy(tenant, payload)
				const typedRows = Arr.map(rows, (row) => ({
					...row,
					startTime: DateTime.formatIso(row.startTime),
					traceId: decodeTraceId(row.traceId),
					spanId: decodeSpanId(row.spanId),
					spanName: decodeSpanName(row.spanName),
					serviceName: decodeServiceName(row.serviceName),
					statusCode: coerceStatusCode(row.statusCode),
				}))
				return new SpanHierarchyResponse({
					data: typedRows,
					truncated,
					...Option.match(Option.fromUndefinedOr(totalSpanCount), {
						onNone: () => undefined,
						onSome: (totalSpanCount) => ({ totalSpanCount }),
					}),
				})
			}),
		spanDetail: ({ payload }: { readonly payload: SpanDetailRequest }) =>
			Effect.gen(function* () {
				const tenant = yield* CurrentTenant.Context
				// A cluster below migration 0085 answers the same span without flags or dropped counts.
				const row = yield* withSpanFidelityFallback(
					(t, pl: typeof payload) => runQueryFirst(Queries.spanDetail, t, pl),
					(t, pl: typeof payload) => runQueryFirst(Queries.spanDetailWithoutFidelity, t, pl),
					tenant,
					payload,
				)
				if (!row) return new SpanDetailResponse({ data: null })
				return new SpanDetailResponse({
					data: {
						traceId: decodeTraceId(row.traceId),
						spanId: decodeSpanId(row.spanId),
						spanAttributes: row.spanAttributes,
						resourceAttributes: row.resourceAttributes,
						// Events, links, scope and sampling ride the same row as the maps.
						...parseSpanDetailFields(row),
					},
				})
			}),
		spanLinkedFrom: ({ payload }: { readonly payload: SpanLinkedFromRequest }) =>
			Effect.gen(function* () {
				const tenant = yield* CurrentTenant.Context
				// A store without `span_links` yet has no links to show, not an error.
				const rows = yield* runQuery(Queries.spanLinkedFrom, tenant, payload).pipe(
					Effect.catchIf(isMissingSpanLinks, () => Effect.succeed([])),
				)
				return new SpanLinkedFromResponse({
					data: Arr.map(Arr.take(rows, SPAN_LINKED_FROM_LIMIT), (row) => ({
						traceId: row.traceId,
						spanId: row.spanId,
						serviceName: row.serviceName,
						spanName: row.spanName,
						spanKind: row.spanKind,
						startTime: DateTime.formatIso(row.timestamp),
					})),
					truncated: rows.length > SPAN_LINKED_FROM_LIMIT,
				})
			}),
		traceSpanEvents: ({ payload }: { readonly payload: TraceSpanEventsRequest }) =>
			Effect.gen(function* () {
				const tenant = yield* CurrentTenant.Context
				const rows = yield* runQuery(Queries.traceSpanEvents, tenant, payload)
				return new TraceSpanEventsResponse({
					data: Arr.flatMap(rows, (row) => {
						const events = Arr.map(parseSpanEvents(row), ({ name, offsetMs }) => ({
							name,
							offsetMs,
						}))
						return events.length === 0 ? [] : [{ spanId: decodeSpanId(row.spanId), events }]
					}),
				})
			}),
		errorsByType: serve.rows(Queries.errorsByType, ErrorsByTypeResponse),
		errorsSpark: serve.rows(Queries.errorsSpark, ErrorsSparkResponse),
		errorsSummary: serve.first(Queries.errorsSummary, ErrorsSummaryResponse),
		errorDetailTraces: serve.rows(Queries.errorDetailTraces, ErrorDetailTracesResponse),
		errorRateByService: serve.rows(Queries.errorRateByService, ErrorRateByServiceResponse),
		profileSampleTypes: serveData(profiles.sampleTypes, ProfileSampleTypesResponse),
		profileDimensions: ({ payload }: { readonly payload: ProfileSampleTypesRequest }) =>
			Effect.gen(function* () {
				const tenant = yield* CurrentTenant.Context
				return yield* profiles.dimensions(tenant, payload)
			}),
		profileStacks: ({ payload }: { readonly payload: ProfileStacksRequest }) =>
			Effect.gen(function* () {
				const tenant = yield* CurrentTenant.Context
				const read = yield* profiles.stacks(tenant, payload)
				return new ProfileStacksResponse(read)
			}),
		listLogs: serve.rows(Queries.listLogs, ListLogsResponse),
		getLog: serve.fallbackRows(
			withLogFidelityFallback,
			Queries.getLog,
			Queries.getLogWithoutFidelity,
			GetLogResponse,
		),
		listMetrics: serve.fallbackRows(
			withMetricTemporalityFallback,
			Queries.listMetricsWithTemporality,
			Queries.listMetrics,
			ListMetricsResponse,
		),
		metricsSummary: serve.rows(Queries.metricsSummary, MetricsSummaryResponse),
		metricDistribution: serve.rows(Queries.metricDistribution, MetricDistributionResponse),
		metricExemplars: serve.rows(Queries.metricExemplars, MetricExemplarsResponse),
	}
}
