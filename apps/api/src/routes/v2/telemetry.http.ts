import { timestampMs } from "@maple/backend-platform/time"
import { nonInterruptCause } from "@maple/backend-platform/describe-cause"
import { HttpApiBuilder } from "effect/http-api"
import { CurrentTenant, MetricName, QueryEngineResultMismatchError } from "@maple/domain/http"
import {
	MapleApiV2,
	paginateOffsetQuery,
	timestamp,
	V2LogIdInvalid,
	V2LogNotFound,
	V2LogQueryInvalid,
	V2MetricQueryInvalid,
	SERVICE_OVERVIEW_OPERATIONS_LIMIT,
	V2ServiceNotFound,
	V2SpanNotFound,
	V2TelemetryBreakdownFilterRequired,
	V2TelemetryBucketCountTooLarge,
	V2TelemetryRangeTooLarge,
	V2TimeRangeInvalid,
	V2TraceNotFound,
	V2TraceQueryInvalid,
	type Timestamp,
	type V2Log,
	type V2LogFilters,
	type V2Metric,
	type V2MetricFilters,
	type V2Service,
	type V2ServiceHealthEntry,
	type V2ServiceMapEdge,
	type V2ServiceOperation,
	type V2ServiceOverviewPoint,
	type V2Span,
	type V2TraceFilters,
	type V2TraceSummary,
} from "@maple/domain/http/v2"
import {
	CH,
	formatWarehouseDateTime,
	parseUtc,
	formatWarehouseDateTimeMs,
	parseWarehouseDateTime,
	serviceHealthSnapshotHours,
	computeBucketSeconds,
	formatRangeSeconds,
	MAX_BREAKDOWN_RANGE_SECONDS,
	MAX_LIST_RANGE_SECONDS,
	MAX_QUERY_RANGE_SECONDS,
	MAX_TIMESERIES_POINTS as MAX_TIMESERIES_BUCKETS,
	MAX_UNFILTERED_BREAKDOWN_RANGE_SECONDS,
	timeWindowViolation,
} from "@maple/query-engine"
import { QueryEngineExecuteRequest } from "@maple/domain/query-engine"
import {
	Number as Num,
	Array as Arr,
	DateTime,
	Effect,
	Option,
	Order,
	Predicate,
	Record as Rec,
	Result,
	Schema,
	String as Str,
} from "effect"
import { Base64Url } from "effect/encoding"
import { decodeKeysetCursor, encodeKeysetCursor } from "@/routes/v2/keyset-cursor"
import { WarehouseQueryService } from "@maple/backend-core/warehouse/WarehouseQueryService"
import {
	TelemetryReadService,
	type ServiceBaselines,
} from "@maple/backend-core/warehouse/TelemetryReadService"
import { QueryEngineService } from "@maple/backend-core/warehouse/QueryEngineService"
import type { OperationRow } from "@maple/backend-core/queries/dashboard-reads"
import { decodeTraceId, decodeSpanId, decodeServiceName } from "../warehouse-ids"

const decodeMetricName = Schema.decodeSync(MetricName)

const PUBLIC_TIMESERIES_DEFAULT_SERIES_LIMIT = 50
const PUBLIC_BREAKDOWN_DEFAULT_LIMIT = 20
// Search endpoints return raw rows, so they carry the query engine's list cap.
const MAX_SEARCH_RANGE_SECONDS = MAX_LIST_RANGE_SECONDS
// Summary endpoints read the 365-day hourly rollups rather than raw tables, so
// they can span far wider than any query-engine kind — no shared equivalent.
const MAX_SUMMARY_RANGE_SECONDS = Num.multiply(Num.multiply(Num.multiply(60, 60), 24), 365)

/**
 * Window bound precision, which has to match the table being read.
 *
 * Raw signal tables (`traces`, `logs`) store `DateTime64`, so a fractional
 * literal is both valid and load-bearing — a log search can legitimately span
 * 200ms, and rounding to whole seconds would widen it.
 *
 * The summary rollups (`service_overview_spans`, the hourly tiers) store plain
 * `DateTime`. There, a fractional literal is a hard `TYPE_MISMATCH`, and the
 * splice's floor arithmetic used to reject it earlier still with
 * `Cannot parse string '…000' as DateTime`. Whole seconds cost nothing on a
 * window measured in hours.
 *
 * Timeseries and breakdowns count as rollup reads: the query engine reads the
 * hourly tiers whenever the filters allow, so they use `"second"` even though
 * their edges come from the raw tables.
 *
 * Required, deliberately: this used to default to `"millisecond"`, so a handler
 * reading a rollup only had to omit it to 500 on every call — which is how
 * `v2ListMetrics` shipped broken against `metric_catalog`. Stating the table's
 * precision is now the price of calling `parseWindow`.
 */
type WindowPrecision = "second" | "millisecond"

const parseWindow = (
	start: string,
	end: string,
	options: {
		readonly precision: WindowPrecision
		readonly maxSeconds?: number
		readonly rangeLabel?: string
		/** The request's names for the two bounds, when they are not `start_time`/`end_time`. */
		readonly params?: { readonly start: string; readonly end: string }
	},
) =>
	Effect.gen(function* () {
		// Both bounds are `Timestamp`, whose schema already rejected anything
		// unparseable at the HTTP boundary — so `Date.parse` cannot be NaN here and
		// ordering is the only thing left to check. Testing all three together used
		// to report an unparseable `start_time` as "end_time must be later than
		// start_time", blaming the wrong parameter.
		const startMs = parseWarehouseDateTime(start)
		const endMs = parseWarehouseDateTime(end)
		const maxSeconds = options.maxSeconds ?? MAX_QUERY_RANGE_SECONDS
		const violation = timeWindowViolation(startMs, endMs, maxSeconds)
		if (violation === "empty") {
			return yield* V2TimeRangeInvalid.make(
				`${options.params?.end ?? "end_time"} must be later than ${options.params?.start ?? "start_time"}.`,
				{ param: options.params?.end ?? "end_time" },
			)
		}
		if (violation === "too_wide") {
			return yield* V2TelemetryRangeTooLarge.make(
				`${options.rangeLabel ?? "Telemetry queries"} support a maximum time range of ${formatRangeSeconds(maxSeconds)}.`,
				{ param: options.params?.start ?? "start_time" },
			)
		}
		const rangeSeconds = Num.divideUnsafe(Num.subtract(endMs, startMs), 1000)
		const format = options.precision === "second" ? formatWarehouseDateTime : formatWarehouseDateTimeMs
		return {
			startTime: format(startMs),
			endTime: format(endMs),
			rangeSeconds,
		}
	})

const chToIso = (value: string): Timestamp => {
	const normalized = Str.includes("T")(value) ? value : Str.replace(" ", "T")(value)
	const zoned = /[zZ]|[+-]\d\d:?\d\d$/.test(normalized) ? normalized : `${normalized}Z`
	const ms = parseWarehouseDateTime(zoned)
	return timestamp(Number.isNaN(ms) ? value : DateTime.formatIso(DateTime.makeUnsafe(ms)))
}

const decodeJsonUnknown = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown))

const parseStringRecord = (value: unknown): Record<string, string> => {
	const parsed = Option.getOrUndefined(decodeJsonUnknown(value))
	if (!Predicate.isObject(parsed)) return {}
	return Rec.fromEntries(
		Arr.map(Rec.toEntries(parsed), ([key, entry]): [string, string] => [
			key,
			typeof entry === "string" ? entry : String(entry),
		]),
	)
}

type LogKey = readonly [timestamp: string, recordIdentity: string]
const compactTimestamp = (value: string) => {
	const match = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})(\.\d+)?$/.exec(value)
	if (match === null) return value
	const epochSeconds = Num.divideUnsafe(parseWarehouseDateTime(`${match[1]} ${match[2]}`), 1000)
	return Number.isSafeInteger(epochSeconds) ? `~${epochSeconds.toString(36)}${match[3] ?? ""}` : value
}
const expandTimestamp = (value: string) => {
	const match = /^~([0-9a-z]+)(\.\d+)?$/.exec(value)
	if (match === null) return value
	const epochSeconds = Number.parseInt(match[1] ?? "", 36)
	if (!Number.isSafeInteger(epochSeconds)) return value
	const seconds = formatWarehouseDateTime(Num.multiply(epochSeconds, 1000))
	return `${seconds}${match[2] ?? ""}`
}
const compactHexId = (value: string) => {
	if (!/^(?:[0-9a-f]{16}|[0-9a-f]{32})$/i.test(value)) return value
	const bytes = Uint8Array.from({ length: Num.divideUnsafe(value.length, 2) }, (_, index) =>
		Number.parseInt(Str.slice(Num.multiply(index, 2), Num.sum(Num.multiply(index, 2), 2))(value), 16),
	)
	return `~${Base64Url.encode(bytes)}`
}
const expandHexId = (value: string): Option.Option<string> => {
	if (!Str.startsWith("~")(value)) return Option.some(value)
	const decoded = Base64Url.decode(Str.slice(1)(value))
	if (Result.isFailure(decoded)) return Option.none()
	return Option.some(
		Arr.join(
			Arr.map([...decoded.success], (byte) => Str.padStart(2, "0")(byte.toString(16))),
			"",
		),
	)
}
const StringPairJson = Schema.fromJsonString(Schema.Tuple([Schema.String, Schema.String]))
const encodeStringPair = Schema.encodeSync(StringPairJson)

const logKey = (row: { exactTimestamp: string; recordIdentity: string }) =>
	encodeStringPair([
		compactTimestamp(row.exactTimestamp),
		compactHexId(row.recordIdentity),
	] satisfies LogKey)

const decodeLogKeyParts = Schema.decodeUnknownOption(StringPairJson)

const parseLogKey = (value: string) =>
	Effect.fromOption(
		Option.flatMap(decodeLogKeyParts(value), ([rawTimestamp, rawIdentity]) => {
			const logTimestamp = expandTimestamp(rawTimestamp)
			if (Number.isNaN(parseWarehouseDateTime(logTimestamp))) return Option.none()
			return expandHexId(rawIdentity).pipe(
				Option.filter((hex) => /^[0-9A-F]{32}$/i.test(hex)),
				Option.map((hex) => [logTimestamp, Str.toUpperCase(hex)] as const),
			)
		}),
		() => V2LogIdInvalid.make(undefined, { param: "id" }),
	)

const toLog = (row: {
	timestamp: DateTime.Utc
	exactTimestamp: string
	severityText: string
	severityNumber: number
	serviceName: string
	body: string
	traceId: string
	spanId: string
	recordIdentity: string
	logAttributes: string
	resourceAttributes: string
}): V2Log => ({
	id: logKey(row),
	object: "log",
	timestamp: timestamp(DateTime.formatIso(row.timestamp)),
	severity_text: row.severityText,
	severity_number: row.severityNumber,
	service_name: decodeServiceName(row.serviceName),
	body: row.body,
	trace_id: row.traceId ? decodeTraceId(row.traceId) : null,
	span_id: row.spanId ? decodeSpanId(row.spanId) : null,
	log_attributes: parseStringRecord(row.logAttributes),
	resource_attributes: parseStringRecord(row.resourceAttributes),
})

const toTraceSummary = (row: {
	traceId: string
	startTime: DateTime.Utc
	durationMs: number
	rootSpanName: string
	rootSpanKind: string
	rootServiceName: string
	statusCode: string
	hasError: number
	deploymentEnvironment: string
	serviceNamespace: string
	httpMethod: string
	httpRoute: string
	httpStatusCode: string
}): V2TraceSummary => ({
	id: decodeTraceId(row.traceId),
	object: "trace",
	start_time: timestamp(DateTime.formatIso(row.startTime)),
	duration_ms: row.durationMs,
	root_span_name: row.rootSpanName,
	root_span_kind: row.rootSpanKind,
	root_service_name: row.rootServiceName,
	root_status_code: row.statusCode,
	root_has_error: row.hasError !== 0,
	deployment_environment: row.deploymentEnvironment || null,
	service_namespace: row.serviceNamespace || null,
	http_method: row.httpMethod || null,
	http_route: row.httpRoute || null,
	http_status_code: row.httpStatusCode || null,
})

const toSpan = (row: {
	traceId: string
	spanId: string
	parentSpanId: string
	spanName: string
	serviceName: string
	spanKind: string
	durationMs: number
	startTime: DateTime.Utc
	statusCode: string
	statusMessage: string
	spanAttributes: string
	resourceAttributes: string
}): V2Span => ({
	id: decodeSpanId(row.spanId),
	object: "span",
	trace_id: decodeTraceId(row.traceId),
	parent_span_id: row.parentSpanId ? decodeSpanId(row.parentSpanId) : null,
	name: row.spanName,
	service_name: row.serviceName,
	kind: row.spanKind,
	start_time: timestamp(DateTime.formatIso(row.startTime)),
	duration_ms: row.durationMs,
	status_code: row.statusCode,
	status_message: row.statusMessage || null,
	attributes: parseStringRecord(row.spanAttributes),
	resource_attributes: parseStringRecord(row.resourceAttributes),
})

const attributeFilters = (
	filters:
		| ReadonlyArray<{
				key: string
				value?: string | number
				operator: "equals" | "exists" | "gt" | "gte" | "lt" | "lte" | "contains"
				negated?: boolean
		  }>
		| undefined,
) =>
	Option.getOrUndefined(
		Option.map(Option.fromUndefinedOr(filters), (filters) =>
			Arr.map(filters, (filter) => ({
				key: filter.key,
				...Option.match(Option.fromUndefinedOr(filter.value), {
					onNone: () => undefined,
					onSome: (value) => ({ value: String(value) }),
				}),
				mode: filter.operator,
				...Option.match(Option.fromUndefinedOr(filter.negated), {
					onNone: () => undefined,
					onSome: (negated) => ({ negated }),
				}),
			})),
		),
	)

const traceFilters = (filters: V2TraceFilters | undefined, groupByAttributeKey?: string) => {
	if (!filters && !groupByAttributeKey) return undefined
	const httpFilters = [
		...(filters?.http_method
			? [{ key: "http.method", value: filters.http_method, mode: "equals" as const }]
			: []),
		...(filters?.http_route
			? [{ key: "http.route", value: filters.http_route, mode: "equals" as const }]
			: []),
		...(filters?.http_status_code
			? [{ key: "http.status_code", value: filters.http_status_code, mode: "equals" as const }]
			: []),
	]
	return {
		serviceName: filters?.service_name,
		spanName: filters?.span_name,
		statusCode: filters?.status_code,
		rootSpansOnly: filters?.span_scope === "root" ? true : undefined,
		errorsOnly: filters?.has_error,
		environments: filters?.deployment_environment ? [filters.deployment_environment] : undefined,
		namespaces: filters?.service_namespace ? [filters.service_namespace] : undefined,
		minDurationMs: filters?.min_duration_ms,
		maxDurationMs: filters?.max_duration_ms,
		groupByAttributeKeys: groupByAttributeKey ? [groupByAttributeKey] : undefined,
		attributeFilters: [...(attributeFilters(filters?.attributes) ?? []), ...httpFilters],
		resourceAttributeFilters: attributeFilters(filters?.resource_attributes),
	}
}

const logFilters = (filters: V2LogFilters | undefined) => {
	if (!filters) return undefined
	const attributes = attributeFilters(filters.attributes)
	const resourceAttributes = attributeFilters(filters.resource_attributes)
	return {
		...Option.match(Option.fromUndefinedOr(filters.service_name), {
			onNone: () => undefined,
			onSome: (service_name) => ({ serviceName: service_name }),
		}),
		...Option.match(Option.fromUndefinedOr(filters.severity), {
			onNone: () => undefined,
			onSome: (severity) => ({ severity }),
		}),
		...Option.match(Option.fromUndefinedOr(filters.minimum_severity), {
			onNone: () => undefined,
			onSome: (minimum_severity) => ({ minSeverity: minimum_severity }),
		}),
		...Option.match(Option.fromUndefinedOr(filters.trace_id), {
			onNone: () => undefined,
			onSome: (trace_id) => ({ traceId: trace_id }),
		}),
		...Option.match(Option.fromUndefinedOr(filters.span_id), {
			onNone: () => undefined,
			onSome: (span_id) => ({ spanId: span_id }),
		}),
		...Option.match(Option.fromUndefinedOr(filters.body_search), {
			onNone: () => undefined,
			onSome: (body_search) => ({ search: body_search }),
		}),
		...(filters.deployment_environment ? { environments: [filters.deployment_environment] } : undefined),
		...(filters.service_namespace ? { namespaces: [filters.service_namespace] } : undefined),
		...Option.match(Option.fromUndefinedOr(attributes), {
			onNone: () => undefined,
			onSome: (attributes) => ({ attributeFilters: attributes }),
		}),
		...Option.match(Option.fromUndefinedOr(resourceAttributes), {
			onNone: () => undefined,
			onSome: (resourceAttributes) => ({ resourceAttributeFilters: resourceAttributes }),
		}),
	}
}

const metricFilters = (
	filters: V2MetricFilters,
	groupByAttributeKey?: string,
	groupByResourceAttributeKey?: string,
) => ({
	metricName: filters.metric_name,
	metricType: filters.metric_type,
	serviceName: filters.service_name,
	groupByAttributeKey,
	groupByResourceAttributeKey,
})

const decodeQueryEngineRequest = <E>(input: unknown, onInvalid: () => E) =>
	Schema.decodeUnknownEffect(QueryEngineExecuteRequest)(input).pipe(Effect.mapError(onInvalid))

const queryResultMismatch = (expectedKind: string, actualKind: string) =>
	new QueryEngineResultMismatchError({
		message: `Expected ${expectedKind} query result, received ${actualKind}`,
		expectedKind,
		actualKind,
	})

const validateTimeseriesBucket = (
	startTime: string,
	endTime: string,
	rangeSeconds: number,
	requestedBucketSeconds: number | undefined,
) => {
	const bucketSeconds =
		requestedBucketSeconds ??
		computeBucketSeconds(parseWarehouseDateTime(startTime), parseWarehouseDateTime(endTime))
	return Num.increment(Math.floor(Num.divideUnsafe(rangeSeconds, bucketSeconds))) > MAX_TIMESERIES_BUCKETS
		? Effect.fail(
				V2TelemetryBucketCountTooLarge.make(
					`bucket_seconds produces more than ${MAX_TIMESERIES_BUCKETS.toLocaleString("en-US")} buckets.`,
					{ param: "bucket_seconds" },
				),
			)
		: Effect.succeed(bucketSeconds)
}

const validateBreakdownRange = (rangeSeconds: number, filters: unknown) => {
	if (rangeSeconds <= MAX_UNFILTERED_BREAKDOWN_RANGE_SECONDS) return Effect.void
	if (
		Predicate.isObject(filters) &&
		Arr.some(Rec.values(filters), (value) =>
			Arr.isArray(value) ? value.length > 0 : value !== undefined && value !== null,
		)
	) {
		return Effect.void
	}
	return Effect.fail(
		V2TelemetryBreakdownFilterRequired.make(
			`Breakdowns over ${formatRangeSeconds(MAX_UNFILTERED_BREAKDOWN_RANGE_SECONDS)} require at least one narrowing filter.`,
			{ param: "filters" },
		),
	)
}

const pivotTimeseries = (
	data: ReadonlyArray<{ readonly bucket: string; readonly series: Readonly<Record<string, number>> }>,
	grouped: boolean,
) => {
	const names = Arr.sort(new Set(Arr.flatMap(data, (point) => Rec.keys(point.series))), Order.String)
	return Arr.map(names, (name) => ({
		group: grouped ? name : null,
		points: Arr.map(
			Arr.filter(data, (point) => name in point.series),
			(point) => ({ timestamp: chToIso(point.bucket), value: Number(point.series[name]) }),
		),
	}))
}

export const HttpV2TracesLive = HttpApiBuilder.group(MapleApiV2, "traces", (handlers) =>
	Effect.gen(function* () {
		const telemetry = yield* TelemetryReadService
		const queryEngine = yield* QueryEngineService

		return handlers
			.handle("search", ({ payload }) =>
				Effect.gen(function* () {
					const tenant = yield* CurrentTenant.Context
					const window = yield* parseWindow(payload.start_time, payload.end_time, {
						maxSeconds: MAX_SEARCH_RANGE_SECONDS,
						rangeLabel: "Trace search",
						precision: "millisecond",
					})
					const limit = payload.limit ?? 20
					const cursorParts = yield* decodeKeysetCursor(payload.cursor, "trc", 2)
					const filters = payload.filters
					const internalFilters = traceFilters(filters)
					const rows = yield* telemetry.searchTraces(
						tenant,
						{
							...Option.match(Option.fromUndefinedOr(filters?.service_name), {
								onNone: () => undefined,
								onSome: (service_name) => ({ serviceName: service_name }),
							}),
							...Option.match(Option.fromUndefinedOr(filters?.span_name), {
								onNone: () => undefined,
								onSome: (span_name) => ({ spanName: span_name }),
							}),
							...Option.match(Option.fromUndefinedOr(filters?.status_code), {
								onNone: () => undefined,
								onSome: (status_code) => ({ statusCode: status_code }),
							}),
							...Option.match(Option.fromUndefinedOr(filters?.has_error), {
								onNone: () => undefined,
								onSome: (has_error) => ({ hasError: has_error }),
							}),
							...Option.match(Option.fromUndefinedOr(filters?.min_duration_ms), {
								onNone: () => undefined,
								onSome: (min_duration_ms) => ({ minDurationMs: min_duration_ms }),
							}),
							...Option.match(Option.fromUndefinedOr(filters?.max_duration_ms), {
								onNone: () => undefined,
								onSome: (max_duration_ms) => ({ maxDurationMs: max_duration_ms }),
							}),
							...Option.match(Option.fromUndefinedOr(filters?.http_method), {
								onNone: () => undefined,
								onSome: (http_method) => ({ httpMethod: http_method }),
							}),
							...Option.match(Option.fromUndefinedOr(filters?.http_route), {
								onNone: () => undefined,
								onSome: (http_route) => ({ httpRoute: http_route }),
							}),
							...Option.match(Option.fromUndefinedOr(filters?.http_status_code), {
								onNone: () => undefined,
								onSome: (http_status_code) => ({ httpStatusCode: http_status_code }),
							}),
							...Option.match(Option.fromUndefinedOr(filters?.deployment_environment), {
								onNone: () => undefined,
								onSome: (deployment_environment) => ({
									deploymentEnv: deployment_environment,
								}),
							}),
							...Option.match(Option.fromUndefinedOr(filters?.service_namespace), {
								onNone: () => undefined,
								onSome: (service_namespace) => ({ namespace: service_namespace }),
							}),
							...Option.match(Option.fromUndefinedOr(filters?.span_scope), {
								onNone: () => undefined,
								onSome: (span_scope) => ({ spanScope: span_scope }),
							}),
							...Option.match(Option.fromUndefinedOr(internalFilters?.attributeFilters), {
								onNone: () => undefined,
								onSome: (attributeFilters) => ({ attributeFilters }),
							}),
							...Option.match(
								Option.fromUndefinedOr(internalFilters?.resourceAttributeFilters),
								{
									onNone: () => undefined,
									onSome: (resourceAttributeFilters) => ({ resourceAttributeFilters }),
								},
							),
							limit: Num.increment(limit),
							...(cursorParts
								? Option.getOrUndefined(
										Option.map(parseUtc(cursorParts[0]), (at) => ({
											cursor: { timestamp: at, traceId: cursorParts[1] },
										})),
									)
								: undefined),
						},
						window,
					)

					const dataRows = rows.slice(0, limit)
					const last = dataRows.at(-1)
					const hasMore = rows.length > limit
					return {
						object: "list" as const,
						data: Arr.map(dataRows, toTraceSummary),
						has_more: hasMore,
						next_cursor:
							hasMore && last
								? encodeKeysetCursor("trc", [
										formatWarehouseDateTime(DateTime.toEpochMillis(last.startTime)),
										last.traceId,
									])
								: null,
					}
				}),
			)
			.handle("timeseries", ({ payload }) =>
				Effect.gen(function* () {
					const tenant = yield* CurrentTenant.Context
					const window = yield* parseWindow(payload.start_time, payload.end_time, {
						maxSeconds: MAX_QUERY_RANGE_SECONDS,
						rangeLabel: "Trace timeseries",
						precision: "second",
					})
					const bucketSeconds = yield* validateTimeseriesBucket(
						payload.start_time,
						payload.end_time,
						window.rangeSeconds,
						payload.bucket_seconds,
					)
					const request = yield* decodeQueryEngineRequest(
						{
							startTime: window.startTime,
							endTime: window.endTime,
							query: {
								kind: "timeseries",
								source: "traces",
								metric: payload.aggregation,
								groupBy: payload.group_by ? [payload.group_by] : undefined,
								bucketSeconds,
								seriesLimit: payload.series_limit ?? PUBLIC_TIMESERIES_DEFAULT_SERIES_LIMIT,
								apdexThresholdMs:
									payload.aggregation === "apdex"
										? (payload.apdex_threshold_ms ?? 500)
										: undefined,
								filters: traceFilters(payload.filters, payload.group_by_attribute_key),
							},
						},
						() => V2TraceQueryInvalid.make(undefined, { param: "aggregation" }),
					)
					const response = yield* queryEngine.execute(tenant, request)

					if (response.result.kind !== "timeseries") {
						return yield* queryResultMismatch("timeseries", response.result.kind)
					}
					return {
						object: "trace_timeseries" as const,
						aggregation: payload.aggregation,
						start_time: timestamp(payload.start_time),
						end_time: timestamp(payload.end_time),
						bucket_seconds: bucketSeconds,
						group_by: payload.group_by ?? null,
						series: pivotTimeseries(response.result.data, payload.group_by !== undefined),
					}
				}),
			)
			.handle("breakdown", ({ payload }) =>
				Effect.gen(function* () {
					const tenant = yield* CurrentTenant.Context
					const window = yield* parseWindow(payload.start_time, payload.end_time, {
						maxSeconds: MAX_BREAKDOWN_RANGE_SECONDS,
						rangeLabel: "Trace breakdown",
						precision: "second",
					})
					yield* validateBreakdownRange(window.rangeSeconds, payload.filters)
					const request = yield* decodeQueryEngineRequest(
						{
							startTime: window.startTime,
							endTime: window.endTime,
							query: {
								kind: "breakdown",
								source: "traces",
								metric: payload.aggregation,
								groupBy: payload.group_by,
								limit: payload.limit ?? PUBLIC_BREAKDOWN_DEFAULT_LIMIT,
								apdexThresholdMs:
									payload.aggregation === "apdex"
										? (payload.apdex_threshold_ms ?? 500)
										: undefined,
								filters: traceFilters(payload.filters, payload.group_by_attribute_key),
							},
						},
						() => V2TraceQueryInvalid.make(undefined, { param: "aggregation" }),
					)
					const response = yield* queryEngine.execute(tenant, request)

					if (response.result.kind !== "breakdown") {
						return yield* queryResultMismatch("breakdown", response.result.kind)
					}
					return {
						object: "trace_breakdown" as const,
						aggregation: payload.aggregation,
						start_time: timestamp(payload.start_time),
						end_time: timestamp(payload.end_time),
						group_by: payload.group_by,
						data: Arr.map(response.result.data, (item) => ({
							name: item.name,
							value: Number(item.value),
						})),
					}
				}),
			)
			.handle("retrieve", ({ params }) =>
				Effect.gen(function* () {
					const tenant = yield* CurrentTenant.Context
					const { rows, truncated } = yield* telemetry.traceSpans(tenant, params.trace_id)
					if (rows.length === 0) return yield* V2TraceNotFound.make()
					const spans = Arr.map(rows, toSpan)
					const startMs = Num.ReducerMin.combineAll(
						Arr.map(spans, (span) => parseWarehouseDateTime(span.start_time)),
					)
					const endMs = Num.ReducerMax.combineAll(
						Arr.map(spans, (span) =>
							Num.sum(parseWarehouseDateTime(span.start_time), span.duration_ms),
						),
					)
					return {
						id: params.trace_id,
						object: "trace" as const,
						start_time: timestamp(DateTime.formatIso(DateTime.makeUnsafe(startMs))),
						end_time: timestamp(DateTime.formatIso(DateTime.makeUnsafe(endMs))),
						duration_ms: Num.subtract(endMs, startMs),
						span_count: spans.length,
						service_count: new Set(Arr.map(spans, (span) => span.service_name)).size,
						truncated,
						spans,
					}
				}),
			)
			.handle("retrieveSpan", ({ params }) =>
				Effect.gen(function* () {
					const tenant = yield* CurrentTenant.Context
					const detail = yield* telemetry
						.span(tenant, params.trace_id, params.span_id)
						.pipe(Effect.map(Option.getOrNull))
					if (!detail) return yield* V2SpanNotFound.make()
					return toSpan(detail)
				}),
			)
	}),
)

export const HttpV2LogsLive = HttpApiBuilder.group(MapleApiV2, "logs", (handlers) =>
	Effect.gen(function* () {
		const telemetry = yield* TelemetryReadService
		const queryEngine = yield* QueryEngineService
		return handlers
			.handle("search", ({ payload }) =>
				Effect.gen(function* () {
					const tenant = yield* CurrentTenant.Context
					const window = yield* parseWindow(payload.start_time, payload.end_time, {
						maxSeconds: MAX_SEARCH_RANGE_SECONDS,
						rangeLabel: "Log search",
						precision: "millisecond",
					})
					const limit = payload.limit ?? 20
					const cursorParts = yield* decodeKeysetCursor(payload.cursor, "log", 5)
					const rows = yield* telemetry.searchLogs(
						tenant,
						{
							...logFilters(payload.filters),
							limit: Num.increment(limit),
							...(cursorParts
								? {
										cursorIdentity: {
											timestamp: cursorParts[0],
											serviceName: cursorParts[1],
											traceId: cursorParts[2],
											spanId: cursorParts[3],
											recordIdentity: cursorParts[4],
										},
									}
								: undefined),
						},
						window,
					)

					const dataRows = rows.slice(0, limit)
					const last = dataRows.at(-1)
					const hasMore = rows.length > limit
					return {
						object: "list" as const,
						data: Arr.map(dataRows, toLog),
						has_more: hasMore,
						next_cursor:
							hasMore && last
								? encodeKeysetCursor("log", [
										last.exactTimestamp,
										last.serviceName,
										last.traceId,
										last.spanId,
										last.recordIdentity,
									])
								: null,
					}
				}),
			)
			.handle("timeseries", ({ payload }) =>
				Effect.gen(function* () {
					const tenant = yield* CurrentTenant.Context
					const window = yield* parseWindow(payload.start_time, payload.end_time, {
						maxSeconds: MAX_QUERY_RANGE_SECONDS,
						rangeLabel: "Log timeseries",
						precision: "second",
					})
					const bucketSeconds = yield* validateTimeseriesBucket(
						payload.start_time,
						payload.end_time,
						window.rangeSeconds,
						payload.bucket_seconds,
					)
					const request = yield* decodeQueryEngineRequest(
						{
							startTime: window.startTime,
							endTime: window.endTime,
							query: {
								kind: "timeseries",
								source: "logs",
								metric: "count",
								groupBy: payload.group_by ? [payload.group_by] : undefined,
								bucketSeconds,
								seriesLimit: payload.series_limit ?? PUBLIC_TIMESERIES_DEFAULT_SERIES_LIMIT,
								filters: logFilters(payload.filters),
							},
						},
						() => V2LogQueryInvalid.make(undefined, { param: "aggregation" }),
					)
					const response = yield* queryEngine.execute(tenant, request)

					if (response.result.kind !== "timeseries") {
						return yield* queryResultMismatch("timeseries", response.result.kind)
					}
					return {
						object: "log_timeseries" as const,
						aggregation: "count" as const,
						start_time: timestamp(payload.start_time),
						end_time: timestamp(payload.end_time),
						bucket_seconds: bucketSeconds,
						group_by: payload.group_by ?? null,
						series: pivotTimeseries(response.result.data, payload.group_by !== undefined),
					}
				}),
			)
			.handle("breakdown", ({ payload }) =>
				Effect.gen(function* () {
					const tenant = yield* CurrentTenant.Context
					const window = yield* parseWindow(payload.start_time, payload.end_time, {
						maxSeconds: MAX_BREAKDOWN_RANGE_SECONDS,
						rangeLabel: "Log breakdown",
						precision: "second",
					})
					yield* validateBreakdownRange(window.rangeSeconds, payload.filters)
					const request = yield* decodeQueryEngineRequest(
						{
							startTime: window.startTime,
							endTime: window.endTime,
							query: {
								kind: "breakdown",
								source: "logs",
								metric: "count",
								groupBy: payload.group_by,
								limit: payload.limit ?? PUBLIC_BREAKDOWN_DEFAULT_LIMIT,
								filters: logFilters(payload.filters),
							},
						},
						() => V2LogQueryInvalid.make(undefined, { param: "aggregation" }),
					)
					const response = yield* queryEngine.execute(tenant, request)

					if (response.result.kind !== "breakdown") {
						return yield* queryResultMismatch("breakdown", response.result.kind)
					}
					return {
						object: "log_breakdown" as const,
						aggregation: "count" as const,
						start_time: timestamp(payload.start_time),
						end_time: timestamp(payload.end_time),
						group_by: payload.group_by,
						data: Arr.map(response.result.data, (item) => ({
							name: item.name,
							value: Number(item.value),
						})),
					}
				}),
			)
			.handle("retrieve", ({ params }) =>
				Effect.gen(function* () {
					const tenant = yield* CurrentTenant.Context
					const [logTimestamp, recordIdentity] = yield* parseLogKey(params.id)
					const row = yield* telemetry
						.log(tenant, { timestamp: logTimestamp, recordIdentity })
						.pipe(Effect.map(Option.getOrNull))
					if (!row) return yield* V2LogNotFound.make()
					return toLog(row)
				}),
			)
	}),
)

export const HttpV2MetricsLive = HttpApiBuilder.group(MapleApiV2, "metrics", (handlers) =>
	Effect.gen(function* () {
		const telemetry = yield* TelemetryReadService
		const queryEngine = yield* QueryEngineService
		return handlers
			.handle("list", ({ query }) =>
				Effect.gen(function* () {
					const tenant = yield* CurrentTenant.Context
					// `metric_catalog.Hour` is a plain DateTime — a fractional bound is a
					// hard TYPE_MISMATCH, not a rounding difference.
					const window = yield* parseWindow(query.start_time, query.end_time, {
						precision: "second",
					})
					const page = yield* paginateOffsetQuery(query, ({ limit, offset }) =>
						telemetry
							.listMetrics(
								tenant,
								{
									...Option.match(Option.fromUndefinedOr(query.service_name), {
										onNone: () => undefined,
										onSome: (service_name) => ({ serviceName: service_name }),
									}),
									...Option.match(Option.fromUndefinedOr(query.metric_type), {
										onNone: () => undefined,
										onSome: (metric_type) => ({ metricType: metric_type }),
									}),
									...Option.match(Option.fromUndefinedOr(query.search), {
										onNone: () => undefined,
										onSome: (search) => ({ search }),
									}),
									limit,
									offset,
								},
								window,
							)
							.pipe(
								Effect.map((rows): ReadonlyArray<V2Metric> =>
									Arr.map(rows, (row) => ({
										object: "metric",
										name: decodeMetricName(row.metricName),
										type: row.metricType,
										service_name: row.serviceName,
										description: row.metricDescription,
										unit: row.metricUnit,
										is_monotonic: row.isMonotonic !== 0,
										data_point_count: row.dataPointCount,
										first_seen: timestamp(DateTime.formatIso(row.firstSeen)),
										last_seen: timestamp(DateTime.formatIso(row.lastSeen)),
									})),
								),
							),
					)
					return { object: "list" as const, ...page }
				}),
			)
			.handle("timeseries", ({ payload }) =>
				Effect.gen(function* () {
					const tenant = yield* CurrentTenant.Context
					const window = yield* parseWindow(payload.start_time, payload.end_time, {
						maxSeconds: MAX_QUERY_RANGE_SECONDS,
						rangeLabel: "Metric timeseries",
						precision: "second",
					})
					const bucketSeconds = yield* validateTimeseriesBucket(
						payload.start_time,
						payload.end_time,
						window.rangeSeconds,
						payload.bucket_seconds,
					)
					const request = yield* decodeQueryEngineRequest(
						{
							startTime: window.startTime,
							endTime: window.endTime,
							query: {
								kind: "timeseries",
								source: "metrics",
								metric: payload.aggregation,
								groupBy: payload.group_by ? [payload.group_by] : undefined,
								bucketSeconds,
								seriesLimit: payload.series_limit ?? PUBLIC_TIMESERIES_DEFAULT_SERIES_LIMIT,
								filters: metricFilters(
									payload.filters,
									payload.group_by_attribute_key,
									payload.group_by_resource_attribute_key,
								),
							},
						},
						() => V2MetricQueryInvalid.make(undefined, { param: "aggregation" }),
					)
					const response = yield* queryEngine.execute(tenant, request)

					if (response.result.kind !== "timeseries") {
						return yield* queryResultMismatch("timeseries", response.result.kind)
					}
					return {
						object: "metric_timeseries" as const,
						aggregation: payload.aggregation,
						start_time: timestamp(payload.start_time),
						end_time: timestamp(payload.end_time),
						bucket_seconds: bucketSeconds,
						group_by: payload.group_by ?? null,
						series: pivotTimeseries(response.result.data, payload.group_by !== undefined),
					}
				}),
			)
			.handle("breakdown", ({ payload }) =>
				Effect.gen(function* () {
					const tenant = yield* CurrentTenant.Context
					const window = yield* parseWindow(payload.start_time, payload.end_time, {
						maxSeconds: MAX_BREAKDOWN_RANGE_SECONDS,
						rangeLabel: "Metric breakdown",
						precision: "second",
					})
					yield* validateBreakdownRange(window.rangeSeconds, payload.filters)
					const request = yield* decodeQueryEngineRequest(
						{
							startTime: window.startTime,
							endTime: window.endTime,
							query: {
								kind: "breakdown",
								source: "metrics",
								metric: payload.aggregation,
								groupBy: payload.group_by,
								limit: payload.limit ?? PUBLIC_BREAKDOWN_DEFAULT_LIMIT,
								filters: metricFilters(
									payload.filters,
									payload.group_by_attribute_key,
									payload.group_by_resource_attribute_key,
								),
							},
						},
						() => V2MetricQueryInvalid.make(undefined, { param: "aggregation" }),
					)
					const response = yield* queryEngine.execute(tenant, request)

					if (response.result.kind !== "breakdown") {
						return yield* queryResultMismatch("breakdown", response.result.kind)
					}
					return {
						object: "metric_breakdown" as const,
						aggregation: payload.aggregation,
						start_time: timestamp(payload.start_time),
						end_time: timestamp(payload.end_time),
						group_by: payload.group_by,
						data: Arr.map(response.result.data, (item) => ({
							name: item.name,
							value: Number(item.value),
						})),
					}
				}),
			)
	}),
)

export const toService = (
	row: {
		serviceName: string
		serviceNamespaces: readonly string[]
		deploymentEnvironments: readonly string[]
		spanCount: number
		errorCount: number
		estimatedErrorCount: number
		estimatedSpanCount: number
		p50LatencyMs: number
		p95LatencyMs: number
		p99LatencyMs: number
	},
	rangeSeconds: number,
	baselines: ServiceBaselines,
): V2Service => {
	const spanCount = row.spanCount
	const estimatedSpanCount = row.estimatedSpanCount
	const estimatedErrorCount = row.estimatedErrorCount
	const baseline = baselines.get(row.serviceName)
	const service: V2Service = {
		object: "service",
		name: decodeServiceName(row.serviceName),
		service_namespaces: [...row.serviceNamespaces],
		deployment_environments: [...row.deploymentEnvironments],
		throughput: Num.divideUnsafe(estimatedSpanCount, rangeSeconds),
		traced_throughput: Num.divideUnsafe(spanCount, rangeSeconds),
		span_count: spanCount,
		error_count: row.errorCount,
		error_rate: estimatedSpanCount > 0 ? Num.divideUnsafe(estimatedErrorCount, estimatedSpanCount) : 0,
		p50_latency_ms: row.p50LatencyMs,
		p95_latency_ms: row.p95LatencyMs,
		p99_latency_ms: row.p99LatencyMs,
		has_sampling: estimatedSpanCount > Num.sum(spanCount, 0.001),
		sampling_weight: spanCount > 0 ? Num.divideUnsafe(estimatedSpanCount, spanCount) : 1,
	}
	// Omitted rather than zeroed when the service has no history: a zero
	// baseline would read as "instant, therefore everything is a regression".
	if (baseline === undefined) return service
	return {
		...service,
		baseline_p95_latency_ms: baseline.p95LatencyMs,
		baseline_span_count: baseline.spanCount,
	}
}

/**
 * The all-metrics timeseries as the overview carries it: one object per
 * bucket, in the engine's bucket order. The engine names the metrics; an
 * absent key is a bucket the engine hole-filled, which reads as zero.
 */
const toOverviewPoints = (
	data: ReadonlyArray<{ readonly bucket: string; readonly series: Readonly<Record<string, number>> }>,
): ReadonlyArray<V2ServiceOverviewPoint> =>
	Arr.map(data, (point) => ({
		timestamp: chToIso(point.bucket),
		span_count: Number(point.series.count ?? 0),
		estimated_span_count: Number(point.series.estimated_span_count ?? point.series.count ?? 0),
		error_rate: Number(point.series.error_rate ?? 0),
		p50_latency_ms: Number(point.series.p50_duration ?? 0),
		p95_latency_ms: Number(point.series.p95_duration ?? 0),
		p99_latency_ms: Number(point.series.p99_duration ?? 0),
	}))

const baselineKey = (serviceName: string, environment: string) => encodeStringPair([serviceName, environment])

/** Baseline per (service, environment); of several namespaces, the busiest one's. */
const baselineByServiceEnvironment = (rows: ReadonlyArray<CH.ServiceHealthBaselineOutput>) =>
	new Map(
		Arr.map(
			Arr.sort(
				rows,
				Order.mapInput(Order.Number, (row: CH.ServiceHealthBaselineOutput) => row.baselineSpanCount),
			),
			(row) => [baselineKey(row.serviceName, row.environment), row] as const,
		),
	)

const isoAt = (epochMs: number): Timestamp => timestamp(DateTime.formatIso(DateTime.makeUnsafe(epochMs)))

const toServiceHealthEntry = (
	row: CH.ServiceHealthSnapshotOutput,
	seconds: number,
): V2ServiceHealthEntry => ({
	object: "service_health.service",
	service_name: decodeServiceName(row.serviceName),
	deployment_environment: row.environment === "" ? null : row.environment,
	request_count: row.requestCount,
	error_count: row.errorCount,
	error_rate: row.requestCount > 0 ? Num.divideUnsafe(row.errorCount, row.requestCount) : 0,
	p95_latency_ms: row.p95LatencyMs,
	throughput: Num.divideUnsafe(row.requestCount, seconds),
})

const toOperation = (row: OperationRow): V2ServiceOperation => ({
	name: row.spanName,
	span_count: row.spanCount,
	estimated_span_count: row.estimatedSpanCount,
	error_count: row.errorCount,
	error_rate: row.errorRate,
	p50_latency_ms: row.p50DurationMs,
	p95_latency_ms: row.p95DurationMs,
	p99_latency_ms: row.p99DurationMs,
})

export const HttpV2ServicesLive = HttpApiBuilder.group(MapleApiV2, "services", (handlers) =>
	Effect.gen(function* () {
		const telemetry = yield* TelemetryReadService
		const queryEngine = yield* QueryEngineService
		const warehouse = yield* WarehouseQueryService

		const execute = (
			tenant: CurrentTenant.TenantSchema,
			window: { startTime: string; endTime: string; rangeSeconds: number },
			baselines: ServiceBaselines,
			opts: CH.ServiceCatalogOpts,
		) =>
			telemetry
				.serviceCatalog(tenant, opts, window)
				.pipe(
					Effect.map((rows) =>
						Arr.map(rows, (row) => toService(row, window.rangeSeconds, baselines)),
					),
				)
		return (
			handlers
				.handle("list", ({ query }) =>
					Effect.gen(function* () {
						const tenant = yield* CurrentTenant.Context
						const window = yield* parseWindow(query.start_time, query.end_time, {
							maxSeconds: MAX_SUMMARY_RANGE_SECONDS,
							// Reads the hourly rollups, whose Timestamp is a plain DateTime.
							precision: "second",
							rangeLabel: "Service queries",
						})
						const baselines = yield* telemetry.serviceBaselines(
							tenant,
							parseWarehouseDateTime(query.start_time),
							{
								...Option.match(Option.fromUndefinedOr(query.deployment_environment), {
									onNone: () => undefined,
									onSome: (deployment_environment) => ({
										deploymentEnvironment: deployment_environment,
									}),
								}),
								...Option.match(Option.fromUndefinedOr(query.service_namespace), {
									onNone: () => undefined,
									onSome: (service_namespace) => ({ serviceNamespace: service_namespace }),
								}),
							},
						)
						const page = yield* paginateOffsetQuery(query, ({ limit, offset }) =>
							execute(tenant, window, baselines, {
								...Option.match(Option.fromUndefinedOr(query.deployment_environment), {
									onNone: () => undefined,
									onSome: (deployment_environment) => ({
										deploymentEnvironment: deployment_environment,
									}),
								}),
								...Option.match(Option.fromUndefinedOr(query.service_namespace), {
									onNone: () => undefined,
									onSome: (service_namespace) => ({ serviceNamespace: service_namespace }),
								}),
								limit,
								offset,
							}),
						)
						return { object: "list" as const, ...page }
					}),
				)
				/**
				 * The dashboard overview's health snapshot, for both windows a "vs previous" tile
				 * needs, run concurrently in one invocation under the dashboard's cache key.
				 */
				.handle("health", ({ payload }) =>
					Effect.gen(function* () {
						const tenant = yield* CurrentTenant.Context
						const windowOptions = {
							maxSeconds: MAX_SUMMARY_RANGE_SECONDS,
							// Reads the hourly aggregate, whose Hour is a plain DateTime.
							precision: "second",
							rangeLabel: "Service health queries",
						} as const
						const window = yield* parseWindow(payload.start_time, payload.end_time, windowOptions)
						const hours = serviceHealthSnapshotHours(window.startTime, window.endTime)
						const previousStart = payload.previous_start_time
						const previousEnd = payload.previous_end_time
						const previousBounds =
							previousStart === undefined || previousEnd === undefined
								? undefined
								: yield* parseWindow(previousStart, previousEnd, {
										...windowOptions,
										params: { start: "previous_start_time", end: "previous_end_time" },
									})
						// Compared as sent: the parsed windows are rounded to the second.
						if (
							previousEnd !== undefined &&
							previousBounds !== undefined &&
							timestampMs(previousEnd) > timestampMs(payload.start_time)
						) {
							return yield* V2TimeRangeInvalid.make(
								"previous_end_time must not be after start_time.",
								{
									param: "previous_end_time",
								},
							)
						}
						const environments = payload.deployment_environment
							? [payload.deployment_environment]
							: undefined
						const read = (
							bounds: { readonly startTime: string; readonly endTime: string },
							seconds: number,
						) =>
							seconds <= 0
								? Effect.succeed([])
								: telemetry
										.serviceHealthSnapshot(tenant, { environments }, bounds)
										.pipe(
											Effect.map((rows) =>
												Arr.map(rows, (row) => toServiceHealthEntry(row, seconds)),
											),
										)
						// The comparison stops where the current window's first hour starts, so the two
						// never count the same hour; it can come out shorter, or empty.
						const previousHours = Option.getOrUndefined(
							Option.map(Option.fromUndefinedOr(previousBounds), (previousBounds) =>
								(() => {
									const widened = serviceHealthSnapshotHours(
										previousBounds.startTime,
										previousBounds.endTime,
									)
									const endMs = Num.ReducerMax.combine(
										widened.startMs,
										Num.ReducerMin.combine(widened.endMs, hours.startMs),
									)
									return {
										startMs: widened.startMs,
										endMs,
										seconds: Num.divideUnsafe(Num.subtract(endMs, widened.startMs), 1000),
									}
								})(),
							),
						)

						// The baseline the dashboard judges latency by: trailing 7 days before the window.
						const baselines = telemetry
							.serviceBaselineRows(tenant, parseWarehouseDateTime(window.startTime), {
								...Option.match(Option.fromUndefinedOr(payload.deployment_environment), {
									onNone: () => undefined,
									onSome: (deployment_environment) => ({
										deploymentEnvironment: deployment_environment,
									}),
								}),
							})
							.pipe(Effect.map(baselineByServiceEnvironment))

						yield* warehouse.warmRoute(tenant)
						const [current, previous, baselineMap] = yield* Effect.all(
							[
								read(window, hours.seconds),
								previousHours === undefined
									? Effect.succeed(null)
									: read(
											{
												startTime: formatWarehouseDateTime(previousHours.startMs),
												endTime: formatWarehouseDateTime(previousHours.endMs),
											},
											previousHours.seconds,
										).pipe(
											Effect.map((rows) => ({
												start_time: isoAt(previousHours.startMs),
												end_time: isoAt(previousHours.endMs),
												services: rows,
											})),
											// The comparison is optional: losing it must not lose the current window.
											Effect.catch((error) =>
												Effect.logWarning(
													"Service health comparison read failed",
												).pipe(
													Effect.annotateLogs({ error: error.message }),
													Effect.andThen(
														Effect.annotateCurrentSpan(
															"maple.service_health.previous_failed",
															true,
														),
													),
													Effect.as(null),
												),
											),
										),
								baselines,
							],
							{ concurrency: 3 },
						)
						const services = Arr.map(current, (entry) => {
							const baseline = baselineMap.get(
								baselineKey(entry.service_name, entry.deployment_environment ?? ""),
							)
							return {
								...entry,
								baseline_p95_latency_ms: baseline?.baselineP95LatencyMs ?? null,
								baseline_span_count: baseline?.baselineSpanCount ?? null,
							}
						})
						return {
							object: "service_health" as const,
							// The whole hours actually read, which every rate here is per.
							start_time: isoAt(hours.startMs),
							end_time: isoAt(hours.endMs),
							services,
							previous,
						}
					}),
				)
				.handle("retrieve", ({ params, query }) =>
					Effect.gen(function* () {
						const tenant = yield* CurrentTenant.Context
						const window = yield* parseWindow(query.start_time, query.end_time, {
							maxSeconds: MAX_SUMMARY_RANGE_SECONDS,
							// Reads the hourly rollups, whose Timestamp is a plain DateTime.
							precision: "second",
							rangeLabel: "Service queries",
						})
						const baselines = yield* telemetry.serviceBaselines(
							tenant,
							parseWarehouseDateTime(query.start_time),
							{},
						)
						const rows = yield* execute(tenant, window, baselines, {
							serviceName: params.name,
							limit: 1,
						})
						if (rows[0] === undefined) return yield* V2ServiceNotFound.make()
						return rows[0]
					}),
				)
				/**
				 * The reads behind a service detail screen, in one Worker invocation.
				 *
				 * The phone used to compose this from six requests (the summary, three
				 * single-metric timeseries, two breakdowns), each re-resolving per-org
				 * config and paying its own round-trip, and painted only when the
				 * slowest landed. Here config resolves once, the three warehouse reads
				 * run concurrently, and the all-metrics timeseries is one query for
				 * every signal rather than one per signal.
				 *
				 * The summary is the screen, so its failure is the request's. The
				 * series and the operations are context next to it and degrade in
				 * place — a null `bucket_seconds` with no points, an empty operations
				 * list — the way the widget summary's sparklines do.
				 */
				.handle("overview", ({ params, query }) =>
					Effect.gen(function* () {
						const tenant = yield* CurrentTenant.Context
						// The series can fall back to raw spans (sub-minute buckets), so the window
						// takes the timeseries range cap rather than the catalog's annual one.
						const window = yield* parseWindow(query.start_time, query.end_time, {
							maxSeconds: MAX_QUERY_RANGE_SECONDS,
							precision: "second",
							rangeLabel: "Service overview queries",
						})
						const bucketSeconds = yield* validateTimeseriesBucket(
							query.start_time,
							query.end_time,
							window.rangeSeconds,
							query.bucket_seconds,
						)
						const environmentFilter = query.deployment_environment
							? { deploymentEnvironment: query.deployment_environment }
							: {}
						const timeseriesRequest = yield* decodeQueryEngineRequest(
							{
								startTime: window.startTime,
								endTime: window.endTime,
								query: {
									kind: "timeseries",
									source: "traces",
									metric: "count",
									allMetrics: true,
									bucketSeconds,
									filters: {
										serviceName: params.name,
										// Entry spans, the same population as the summary. It is also
										// what routes the read to the minutely/hourly rollups: without
										// it every span of the service is scanned raw (23s+ on a busy one).
										rootSpansOnly: true,
										...(query.deployment_environment
											? { environments: [query.deployment_environment] }
											: undefined),
									},
								},
							},
							() => V2TraceQueryInvalid.make(undefined, { param: "bucket_seconds" }),
						)

						yield* warehouse.warmRoute(tenant)

						const summary = Effect.gen(function* () {
							const baselines = yield* telemetry.serviceBaselines(
								tenant,
								parseWarehouseDateTime(query.start_time),
								environmentFilter,
							)
							const rows = yield* execute(tenant, window, baselines, {
								serviceName: params.name,
								...environmentFilter,
								limit: 1,
							})
							return rows[0]
						})

						const points = queryEngine.execute(tenant, timeseriesRequest).pipe(
							Effect.map((response) =>
								response.result.kind === "timeseries"
									? toOverviewPoints(response.result.data)
									: [],
							),
							Effect.catchCauseFilter(nonInterruptCause, (cause) =>
								Effect.as(
									Effect.logWarning("v2 service overview timeseries read failed", cause),
									null,
								),
							),
						)

						const operations = telemetry
							.serviceOperations(
								tenant,
								{
									serviceName: params.name,
									environments: query.deployment_environment
										? [query.deployment_environment]
										: undefined,
									limit: SERVICE_OVERVIEW_OPERATIONS_LIMIT,
								},
								window,
							)
							.pipe(
								Effect.map((rows) => Arr.map(rows, toOperation)),
								Effect.catchCauseFilter(nonInterruptCause, (cause) =>
									Effect.as(
										Effect.logWarning(
											"v2 service overview operations read failed",
											cause,
										),
										[] as ReadonlyArray<V2ServiceOperation>,
									),
								),
							)

						const [service, series, operationRows] = yield* Effect.all(
							[summary, points, operations],
							{ concurrency: 3 },
						)
						if (service === undefined) return yield* V2ServiceNotFound.make()
						return {
							object: "service_overview" as const,
							service,
							start_time: timestamp(query.start_time),
							end_time: timestamp(query.end_time),
							bucket_seconds: series === null ? null : bucketSeconds,
							points: series ?? [],
							operations: operationRows,
						}
					}),
				)
		)
	}),
)

const toMapEdge = (row: {
	sourceService: string
	targetService: string
	callCount: number
	errorCount: number
	avgDurationMs: number
	maxDurationMs: number
	estimatedSpanCount: number
}): V2ServiceMapEdge => {
	const calls = row.callCount
	const estimated = row.estimatedSpanCount
	const errors = row.errorCount
	return {
		object: "service_map.edge",
		source_service: row.sourceService,
		target_service: row.targetService,
		call_count: calls,
		estimated_call_count: estimated,
		error_count: errors,
		error_rate: calls > 0 ? Num.divideUnsafe(errors, calls) : 0,
		avg_duration_ms: row.avgDurationMs,
		max_duration_ms: row.maxDurationMs,
		has_sampling: estimated > Num.sum(calls, 0.001),
		sampling_weight: calls > 0 ? Num.divideUnsafe(estimated, calls) : 1,
	}
}

/**
 * The values every other endpoint's `deployment_environment` filter accepts.
 *
 * `"discovery"` rather than `"aggregation"`: the read is a `GROUP BY` over one
 * LowCardinality column, and clients poll it to keep an environment picker
 * populated. A cheap ceiling is the honest description of that work, and it
 * stops a slow one from spending an analytical budget it never needed.
 */
export const HttpV2EnvironmentsLive = HttpApiBuilder.group(MapleApiV2, "environments", (handlers) =>
	Effect.gen(function* () {
		const telemetry = yield* TelemetryReadService
		return handlers.handle("list", ({ query }) =>
			Effect.gen(function* () {
				const tenant = yield* CurrentTenant.Context
				const window = yield* parseWindow(query.start_time, query.end_time, {
					maxSeconds: MAX_SUMMARY_RANGE_SECONDS,
					// Reads the hourly rollups, whose Timestamp is a plain DateTime.
					precision: "second",
					rangeLabel: "Environment queries",
				})
				const rows = yield* telemetry.environments(tenant, window)

				return {
					object: "list" as const,
					data: Arr.map(rows, (row) => ({ object: "environment" as const, name: row.environment })),
					// The query's own limit sits well above any real organization's
					// environment count, so a page is always the whole list. Paginating
					// would hand clients a cursor that is never non-null.
					has_more: false,
					next_cursor: null,
				}
			}),
		)
	}),
)

export const HttpV2ServiceMapLive = HttpApiBuilder.group(MapleApiV2, "serviceMap", (handlers) =>
	Effect.gen(function* () {
		const telemetry = yield* TelemetryReadService
		return handlers.handle("retrieve", ({ query }) =>
			Effect.gen(function* () {
				const tenant = yield* CurrentTenant.Context
				const window = yield* parseWindow(query.start_time, query.end_time, {
					maxSeconds: MAX_SUMMARY_RANGE_SECONDS,
					// Reads the hourly rollups, whose Timestamp is a plain DateTime.
					precision: "second",
					rangeLabel: "Service map queries",
				})
				const rows = yield* telemetry.serviceMap(
					tenant,
					{
						...Option.match(Option.fromUndefinedOr(query.service_name), {
							onNone: () => undefined,
							onSome: (service_name) => ({ serviceName: service_name }),
						}),
						...Option.match(Option.fromUndefinedOr(query.deployment_environment), {
							onNone: () => undefined,
							onSome: (deployment_environment) => ({ deploymentEnv: deployment_environment }),
						}),
					},
					window,
				)

				return {
					object: "service_map" as const,
					start_time: timestamp(query.start_time),
					end_time: timestamp(query.end_time),
					edges: Arr.map(rows, toMapEdge),
				}
			}),
		)
	}),
)
