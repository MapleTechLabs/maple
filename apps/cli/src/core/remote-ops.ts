// v2-backed implementations of the CLI operations, used in remote mode.
//
// Each function returns the same output type as its local counterpart in
// `@maple/query-engine/observability`, so commands and renderers are unaware
// of which backend answered. Where v2 cannot express what local mode returns,
// the operation fails loudly (see `unsupportedInRemote`) rather than quietly
// returning a narrower answer; a partially-correct observability answer is
// worse than a refusal, because nothing about the output says it was partial.

import { WarehouseClientError } from "@maple/domain/http/warehouse-errors"
import {
	Number as Num,
	DateTime,
	Effect,
	Option,
	Predicate,
	Schema,
	Array as Arr,
	Record as Rec,
	String as Str,
} from "effect"
import { MetricName, ServiceName, SpanId, TraceId } from "@maple/domain"
import { AlertIncidentPublicId, AlertRulePublicId, type V2AlertIncident } from "@maple/domain/http/v2"
import { MAX_LIST_RANGE_SECONDS } from "@maple/query-engine"
import type {
	InspectTraceOutput,
	LogEntry,
	SearchLogsOutput,
	SearchTracesOutput,
	ServiceEdge,
	ServiceSummary,
	SpanNode,
	SpanResult,
} from "@maple/query-engine/observability"
import type { ListMetricsRow as ListMetricsOutput } from "@maple/query-engine/ch"
import { CliNotFoundError, CliUsageError } from "../lib/errors"
import type { Range } from "./time"
import { type MapleV2Client, toV2Window, unsupportedInRemote } from "./v2-client"

/**
 * v2 list endpoints cap `limit` at 100 (LIST_LIMIT_MAX) and paginate by opaque
 * cursor. Local mode has no such ceiling, so a remote list can be shorter than
 * the same command run locally. Requesting the maximum keeps the gap as small
 * as the API allows.
 */
const V2_LIST_MAX = 100

const clampListLimit = (limit: number): number => Num.ReducerMin.combine(limit, V2_LIST_MAX)

/**
 * Rows of a cursor-paged list until `wanted` of them, a page with the `isSought` row, or its end, so a
 * cut page never reads as the whole list.
 */
const pagedRows = <A, E, R>(
	wanted: number,
	readPage: (query: {
		readonly limit: number
		readonly cursor?: string
	}) => Effect.Effect<{ readonly data: ReadonlyArray<A>; readonly next_cursor: string | null }, E, R>,
	isSought: (row: A) => boolean = () => false,
	rows: ReadonlyArray<A> = [],
	cursor: Option.Option<string> = Option.none(),
): Effect.Effect<ReadonlyArray<A>, E, R> =>
	Effect.flatMap(
		readPage({
			limit: clampListLimit(Num.subtract(wanted, rows.length)),
			...Option.match(cursor, { onNone: () => undefined, onSome: (cursor) => ({ cursor }) }),
		}),
		(page) => {
			const read = [...rows, ...page.data]
			return page.next_cursor === null ||
				page.data.length === 0 ||
				read.length >= wanted ||
				Arr.some(page.data, isSought)
				? Effect.succeed(read)
				: pagedRows(wanted, readPage, isSought, read, Option.some(page.next_cursor))
		},
	)

/** A hundred pages; the MCP trace search stops at the same offset. */
const MAX_TRACE_OFFSET = 10_000

/** v2 filters take branded ids; decode rather than cast so a bad value fails here. */
const serviceName = (value: string) => Schema.decodeSync(ServiceName)(value)
const traceId = (value: string) => Schema.decodeSync(TraceId)(value)

export const listServices = (
	client: MapleV2Client,
	p: { range: Range; environment: Option.Option<string> },
) =>
	Effect.map(
		pagedRows(Number.POSITIVE_INFINITY, (page) =>
			client.services.list({
				query: {
					...toV2Window(p.range),
					...page,
					...Option.match(p.environment, {
						onNone: () => undefined,
						onSome: (deployment_environment) => ({ deployment_environment }),
					}),
				},
			}),
		),
		(list) =>
			Arr.map(list, (s): ServiceSummary => ({
				name: s.name,
				throughput: s.throughput,
				errorCount: s.error_count,
				errorRate: s.error_rate,
				p50Ms: s.p50_latency_ms,
				p95Ms: s.p95_latency_ms,
				p99Ms: s.p99_latency_ms,
			})),
	)

const SERVICE_NOT_FOUND_TAG = "@maple/http/v2/ServiceNotFoundError"

/** A v2 client failure is the decoded public envelope, `{ error: { _tag, ... } }`. */
const isV2ErrorTagged = (tag: string) => (error: unknown) =>
	Predicate.hasProperty(error, "error") && Predicate.isTagged(error.error, tag)

/** `services.retrieve` looks the name up directly, so no list page can hide it. */
export const serviceHasTelemetry = (client: MapleV2Client, p: { service: string; range: Range }) =>
	client.services.retrieve({ params: { name: serviceName(p.service) }, query: toV2Window(p.range) }).pipe(
		Effect.as(true),
		Effect.catchIf(isV2ErrorTagged(SERVICE_NOT_FOUND_TAG), () => Effect.succeed(false)),
	)

export const serviceMap = (
	client: MapleV2Client,
	p: { range: Range; service: Option.Option<string>; environment: Option.Option<string> },
) =>
	Effect.map(
		client.serviceMap.retrieve({
			query: {
				...toV2Window(p.range),
				...Option.match(p.service, {
					onNone: () => undefined,
					onSome: (service) => ({ service_name: serviceName(service) }),
				}),
				...Option.match(p.environment, {
					onNone: () => undefined,
					onSome: (deployment_environment) => ({ deployment_environment }),
				}),
			},
		}),
		(map) =>
			Arr.map(map.edges, (e): ServiceEdge => ({
				sourceService: e.source_service,
				targetService: e.target_service,
				callCount: e.call_count,
				errorCount: e.error_count,
				avgDurationMs: e.avg_duration_ms,
				maxDurationMs: e.max_duration_ms,
			})),
	)

export const searchTraces = (
	client: MapleV2Client,
	p: {
		range: Range
		service: Option.Option<string>
		spanName: Option.Option<string>
		hasError: boolean
		minDurationMs: Option.Option<number>
		maxDurationMs: Option.Option<number>
		httpMethod: Option.Option<string>
		environment: Option.Option<string>
		limit: number
		offset: number
	},
) => {
	// Local mode answers a span-name filter with a span-level scan, matching the
	// name as a substring. /v2/traces/search only ever returns root-based
	// summaries and matches the name exactly, so neither the rows nor the
	// matching are what `--span-name` means here.
	if (Option.isSome(p.spanName)) {
		return unsupportedInRemote(
			"span_search",
			"filtering by span name searches individual spans by substring, and /v2/traces/search returns root spans matched on an exact name.",
		)
	}
	if (p.offset > MAX_TRACE_OFFSET) {
		return Effect.fail(
			new WarehouseClientError({
				message: `--offset goes up to ${MAX_TRACE_OFFSET} against a workspace. Narrow the time window to reach older traces.`,
				pipeName: "list_traces",
			}),
		)
	}
	const limit = clampListLimit(p.limit)
	const search = (page: { readonly limit: number; readonly cursor?: string }) =>
		client.traces.search({
			payload: {
				...toV2Window(p.range),
				...page,
				filters: {
					span_scope: "root",
					...Option.match(p.service, {
						onNone: () => undefined,
						onSome: (service) => ({ service_name: serviceName(service) }),
					}),
					...(p.hasError ? { has_error: true } : undefined),
					...Option.match(p.minDurationMs, {
						onNone: () => undefined,
						onSome: (min_duration_ms) => ({ min_duration_ms }),
					}),
					...Option.match(p.maxDurationMs, {
						onNone: () => undefined,
						onSome: (max_duration_ms) => ({ max_duration_ms }),
					}),
					...Option.match(p.httpMethod, {
						onNone: () => undefined,
						onSome: (http_method) => ({ http_method }),
					}),
					...Option.match(p.environment, {
						onNone: () => undefined,
						onSome: (deployment_environment) => ({ deployment_environment }),
					}),
				},
			},
		})
	// v2 pages by cursor, so a later page reads the rows before it, and one after it to know of more.
	const end = Num.sum(p.offset, limit)
	const page =
		p.offset === 0
			? Effect.map(search({ limit }), (list) => ({ rows: list.data, hasMore: list.has_more }))
			: Effect.map(pagedRows(Num.increment(end), search), (rows) => ({
					rows: rows.slice(p.offset, end),
					hasMore: rows.length > end,
				}))
	return Effect.map(page, ({ rows, hasMore }): SearchTracesOutput => ({
		timeRange: p.range,
		// Every row is a root span, so the span fields describe the root. v2
		// search carries no attribute maps or span id; those are only available
		// per-span via `GET /v2/traces/:id`.
		spans: Arr.map(rows, (t): SpanResult => ({
			traceId: t.id,
			spanId: null,
			spanName: t.root_span_name,
			serviceName: t.root_service_name,
			durationMs: t.duration_ms,
			statusCode: t.root_status_code,
			statusMessage: "",
			attributes: {},
			resourceAttributes: {},
			timestamp: t.start_time,
		})),
		pagination: { offset: p.offset, limit, hasMore },
	}))
}

/** Rebuild the nested span tree v2 flattens into a parent-linked collection. */
const buildSpanTree = (
	spans: ReadonlyArray<{
		id: string
		parent_span_id: string | null
		name: string
		service_name: string
		kind: string
		duration_ms: number
		start_time: string
		status_code: string
		status_message: string | null
		attributes: Record<string, string>
		resource_attributes: Record<string, string>
	}>,
): SpanNode[] => {
	const nodes = new Map<string, SpanNode>()
	for (const s of spans) {
		nodes.set(s.id, {
			spanId: Schema.decodeSync(SpanId)(s.id),
			parentSpanId: s.parent_span_id ?? "",
			spanName: s.name,
			serviceName: s.service_name,
			spanKind: s.kind,
			durationMs: s.duration_ms,
			startTime: s.start_time,
			statusCode: s.status_code,
			statusMessage: s.status_message ?? "",
			attributes: s.attributes,
			resourceAttributes: s.resource_attributes,
			children: [],
		})
	}
	const roots: SpanNode[] = []
	for (const s of spans) {
		const node = nodes.get(s.id)
		if (!node) continue
		const parent = s.parent_span_id ? nodes.get(s.parent_span_id) : undefined
		// A span whose parent is absent from the trace (sampled away, or the
		// trace was truncated) is surfaced as a root rather than dropped.
		if (parent) parent.children.push(node)
		else roots.push(node)
	}
	return roots
}

const TRACE_NOT_FOUND_TAG = "@maple/http/v2/TraceNotFoundError"

const SEARCH_CAP_MS = Num.multiply(MAX_LIST_RANGE_SECONDS, 1000)

/**
 * The log search windows covering a trace's own bounds, oldest first. The trace
 * reports its bounds truncated to the millisecond while logs keep nanoseconds,
 * so the end is pushed out 1 ms; that also gives a trace whose spans share one
 * instant (workerd only advances the clock across I/O) the non-empty window the
 * logs search requires. A trace longer than the search cap is split into
 * windows that share their boundary instant, so nothing falls between them.
 */
export const traceLogWindows = (
	start: string,
	end: string,
): ReadonlyArray<{ readonly start_time: string; readonly end_time: string }> => {
	const endMs = Num.increment(DateTime.makeUnsafe(end).epochMilliseconds)
	const from = (startMs: number): ReadonlyArray<{ start_time: string; end_time: string }> => {
		const windowEndMs = Num.ReducerMin.combine(Num.sum(startMs, SEARCH_CAP_MS), endMs)
		const window = {
			start_time: DateTime.formatIso(DateTime.makeUnsafe(startMs)),
			end_time: DateTime.formatIso(DateTime.makeUnsafe(windowEndMs)),
		}
		return windowEndMs >= endMs ? [window] : [window, ...from(windowEndMs)]
	}
	return from(DateTime.makeUnsafe(start).epochMilliseconds)
}

export const inspectTrace = (client: MapleV2Client, p: { traceId: string }) =>
	Effect.gen(function* () {
		const id = traceId(p.traceId)
		const trace = yield* client.traces.retrieve({ params: { trace_id: id } }).pipe(
			Effect.catchIf(isV2ErrorTagged(TRACE_NOT_FOUND_TAG), () =>
				Effect.fail(
					new CliNotFoundError({
						message: `trace ${p.traceId} not found in the workspace`,
						hint: "check the id, or look it up with `maple traces`",
					}),
				),
			),
		)
		// v2 retrieves a trace by id alone, so `--since/--start/--end` do not
		// apply here. The trace reports its own bounds, which are exactly the
		// window its logs fall in. Logs come back newest first, so searching the
		// windows newest first and keeping the first V2_LIST_MAX matches what one
		// uncapped search would return. A log on a shared boundary comes back from
		// both windows, hence the dedupe by id.
		const pages = yield* Effect.forEach(
			[...traceLogWindows(trace.start_time, trace.end_time)].reverse(),
			(window) =>
				client.logs.search({ payload: { ...window, limit: V2_LIST_MAX, filters: { trace_id: id } } }),
			{ concurrency: 4 },
		)
		const logs = {
			data: [
				...new Map(
					Arr.map(
						Arr.flatMap(pages, (page) => page.data),
						(l) => [l.id, l],
					),
				).values(),
			].slice(0, V2_LIST_MAX),
		}
		return {
			traceId: trace.id,
			serviceCount: trace.service_count,
			spanCount: trace.span_count,
			// v2 reports the cap but not the stored span count, so `totalSpanCount` stays unset.
			truncated: trace.truncated,
			rootDurationMs: trace.duration_ms,
			spans: buildSpanTree(trace.spans),
			logs: Arr.map(logs.data, (l) => ({
				timestamp: l.timestamp,
				severityText: l.severity_text,
				serviceName: l.service_name,
				body: l.body,
				spanId: l.span_id ?? "",
			})),
		} satisfies InspectTraceOutput
	})

const toLogEntry = (l: {
	timestamp: string
	severity_text: string
	service_name: string
	body: string
	trace_id: string | null
	span_id: string | null
}): LogEntry => ({
	timestamp: l.timestamp,
	severityText: l.severity_text,
	serviceName: l.service_name,
	body: l.body,
	traceId: l.trace_id ?? "",
	spanId: l.span_id ?? "",
})

const logFilters = (p: {
	service: Option.Option<string>
	severity: Option.Option<string>
	search: Option.Option<string>
	traceId: Option.Option<string>
	environment: Option.Option<string>
}) => ({
	...Option.match(p.service, {
		onNone: () => undefined,
		onSome: (service) => ({ service_name: serviceName(service) }),
	}),
	...Option.match(p.severity, { onNone: () => undefined, onSome: (severity) => ({ severity }) }),
	...Option.match(p.search, { onNone: () => undefined, onSome: (body_search) => ({ body_search }) }),
	...Option.match(p.traceId, { onNone: () => undefined, onSome: (id) => ({ trace_id: traceId(id) }) }),
	...Option.match(p.environment, {
		onNone: () => undefined,
		onSome: (deployment_environment) => ({ deployment_environment }),
	}),
})

export const searchLogs = (
	client: MapleV2Client,
	p: {
		range: Range
		service: Option.Option<string>
		severity: Option.Option<string>
		search: Option.Option<string>
		traceId: Option.Option<string>
		environment: Option.Option<string>
		limit: number
		offset: number
		includeAttributes: boolean
	},
) => {
	if (p.offset > 0) {
		return unsupportedInRemote(
			"list_logs",
			"/v2/logs/search paginates by opaque cursor, and the search that takes --offset returns no attributes; drop --attributes to page with --offset.",
		)
	}
	const limit = clampListLimit(p.limit)
	return Effect.gen(function* () {
		const filters = logFilters(p)
		const [page, series] = yield* Effect.all(
			[
				client.logs.search({ payload: { ...toV2Window(p.range), limit, filters } }),
				// `total` is the match count for the whole window, not the page, so
				// it needs its own aggregate: the page length would under-report
				// exactly when it matters (a truncated result).
				client.logs.timeseries({
					payload: { ...toV2Window(p.range), aggregation: "count", filters },
				}),
			],
			{ concurrency: 2 },
		)
		const total = Arr.reduce(series.series, 0, (sum, s) =>
			Num.sum(
				sum,
				Arr.reduce(s.points, 0, (acc, pt) => Num.sum(acc, pt.value)),
			),
		)
		return {
			timeRange: p.range,
			total,
			logs: Arr.map(page.data, (l) =>
				p.includeAttributes
					? {
							...toLogEntry(l),
							attributes: Rec.fromEntries(
								Arr.filter(Rec.toEntries(l.log_attributes), ([, v]) => v !== ""),
							),
						}
					: toLogEntry(l),
			),
			pagination: { offset: 0, limit, hasMore: page.has_more },
		} satisfies SearchLogsOutput
	})
}

/**
 * v2 speaks snake_case resources; local mode returns the warehouse's
 * `ListMetricsOutput` rows. `maple metrics` must print the same columns either
 * way, so the resource is mapped back onto the local row shape rather than
 * passed through: the pass-through renamed every column in remote mode.
 */
export const listMetrics = (
	client: MapleV2Client,
	p: {
		range: Range
		service: Option.Option<string>
		search: Option.Option<string>
		limit: number
		/** Stop at the page that holds this exact name. */
		untilName?: string
	},
) =>
	Effect.map(
		pagedRows(
			p.limit,
			(page) =>
				client.metrics.list({
					query: {
						...toV2Window(p.range),
						...page,
						...Option.match(p.service, {
							onNone: () => undefined,
							onSome: (service) => ({ service_name: serviceName(service) }),
						}),
						...Option.match(p.search, {
							onNone: () => undefined,
							onSome: (search) => ({ search }),
						}),
					},
				}),
			(metric) => metric.name === p.untilName,
		),
		(list) =>
			Arr.map(list, (m): ListMetricsOutput => ({
				metricName: m.name,
				metricType: m.type,
				serviceName: m.service_name,
				metricDescription: m.description,
				metricUnit: m.unit,
				dataPointCount: m.data_point_count,
				firstSeen: m.first_seen,
				lastSeen: m.last_seen,
				isMonotonic: m.is_monotonic,
			})),
	)

/**
 * Local mode emits every metric per bucket from one pipe; v2 answers one
 * aggregation per request. Issuing them together and merging by timestamp
 * keeps the command's output shape rather than silently narrowing it to a
 * single series.
 *
 * `apdex` is deliberately absent: v2 requires an explicit
 * `apdex_threshold_ms` and the command exposes no threshold flag, so any value
 * chosen here would be invented.
 *
 * The row keys are local mode's (`bucket`, `groupName`, `avgDuration`, …), not
 * v2's: `maple timeseries`/`breakdown` print whatever keys the row carries, so
 * naming them after the wire made the same command emit different columns per
 * backend. The apdex columns local mode also returns are simply absent here.
 */
const TRACE_AGGREGATIONS = [
	["count", "count"],
	["avgDuration", "avg_duration"],
	["p50Duration", "p50_duration"],
	["p95Duration", "p95_duration"],
	["p99Duration", "p99_duration"],
	["errorRate", "error_rate"],
] as const

type TraceGroupBy = "service" | "span_name" | "status_code" | "http_method"

const traceGroupBy = (groupBy: string): TraceGroupBy | undefined =>
	groupBy === "service" || groupBy === "span_name" || groupBy === "status_code" || groupBy === "http_method"
		? groupBy
		: undefined

const traceFilters = (p: {
	service: Option.Option<string>
	spanName: Option.Option<string>
	errorsOnly: boolean
	environment: Option.Option<string>
}) => ({
	...Option.match(p.service, {
		onNone: () => undefined,
		onSome: (service) => ({ service_name: serviceName(service) }),
	}),
	...Option.match(p.spanName, { onNone: () => undefined, onSome: (span_name) => ({ span_name }) }),
	...(p.errorsOnly ? { has_error: true } : undefined),
	...Option.match(p.environment, {
		onNone: () => undefined,
		onSome: (deployment_environment) => ({ deployment_environment }),
	}),
})

export const tracesTimeseries = (
	client: MapleV2Client,
	p: {
		range: Range
		service: Option.Option<string>
		spanName: Option.Option<string>
		groupBy: string
		errorsOnly: boolean
		environment: Option.Option<string>
		bucketSeconds: Option.Option<number>
	},
) =>
	Effect.gen(function* () {
		const group = traceGroupBy(p.groupBy)
		const filters = traceFilters(p)
		const results = yield* Effect.all(
			Arr.map(TRACE_AGGREGATIONS, ([, aggregation]) =>
				client.traces.timeseries({
					payload: {
						...toV2Window(p.range),
						aggregation,
						filters,
						...(group ? { group_by: group } : undefined),
						...Option.match(
							Option.filter(p.bucketSeconds, (seconds) => seconds > 0),
							{
								onNone: () => undefined,
								onSome: (bucket_seconds) => ({ bucket_seconds }),
							},
						),
					},
				}),
			),
			{ concurrency: TRACE_AGGREGATIONS.length },
		)

		// Merge the parallel series into one row per (bucket, group), matching the
		// tabular shape `--format table` expects.
		const rows = new Map<string, Record<string, unknown>>()
		Arr.forEach(Arr.zip(TRACE_AGGREGATIONS, results), ([[field], result]) => {
			for (const series of result.series) {
				for (const point of series.points) {
					const key = `${point.timestamp}\0${series.group ?? ""}`
					const row = rows.get(key) ?? { bucket: point.timestamp, groupName: series.group ?? "" }
					row[field] = point.value
					rows.set(key, row)
				}
			}
		})
		return Array.from(rows.values()).sort((a, b) => Str.localeCompare(String(b.bucket))(String(a.bucket)))
	})

export const tracesBreakdown = (
	client: MapleV2Client,
	p: {
		range: Range
		service: Option.Option<string>
		spanName: Option.Option<string>
		groupBy: string
		limit: number
		errorsOnly: boolean
		environment: Option.Option<string>
	},
) =>
	Effect.gen(function* () {
		const group = traceGroupBy(p.groupBy) ?? "service"
		const filters = traceFilters(p)
		const results = yield* Effect.all(
			Arr.map(TRACE_AGGREGATIONS, ([, aggregation]) =>
				client.traces.breakdown({
					payload: {
						...toV2Window(p.range),
						aggregation,
						group_by: group,
						filters,
						...(p.limit > 0 ? { limit: clampListLimit(p.limit) } : undefined),
					},
				}),
			),
			{ concurrency: TRACE_AGGREGATIONS.length },
		)

		const rows = new Map<string, Record<string, unknown>>()
		Arr.forEach(Arr.zip(TRACE_AGGREGATIONS, results), ([[field], result]) => {
			for (const item of result.data) {
				const row = rows.get(item.name) ?? { name: item.name }
				row[field] = item.value
				rows.set(item.name, row)
			}
		})
		return Array.from(rows.values())
	})

/** One metric's series, one point per bucket and service, over `/v2/metrics/timeseries`. */
export const metricTimeseries = (
	client: MapleV2Client,
	p: {
		range: Range
		name: string
		metricType: "sum" | "gauge" | "histogram" | "exponential_histogram"
		aggregation: "rate" | "avg"
		bucketSeconds: number
		service: Option.Option<string>
	},
) =>
	Effect.map(
		client.metrics.timeseries({
			payload: {
				...toV2Window(p.range),
				aggregation: p.aggregation,
				filters: {
					metric_name: Schema.decodeSync(MetricName)(p.name),
					metric_type: p.metricType,
					...Option.match(p.service, {
						onNone: () => undefined,
						onSome: (service) => ({ service_name: serviceName(service) }),
					}),
				},
				group_by: "service",
				bucket_seconds: p.bucketSeconds,
			},
		}),
		(result) =>
			Arr.flatMap(result.series, (series) =>
				Arr.map(series.points, (point) => ({
					bucket: point.timestamp,
					service: series.group ?? "",
					value: point.value,
				})),
			),
	)

/** Prometheus metric names, from the workspace's Prometheus API (`label/__name__/values`). */
export const promqlMetricNames = (client: MapleV2Client, p: { range: Range }) => {
	const window = toV2Window(p.range)
	return Effect.map(
		client.prometheus.labelValues({
			params: { name: "__name__" },
			query: { start: window.start_time, end: window.end_time },
		}),
		(response) => response.data,
	)
}

const INCIDENT_NOT_FOUND_TAG = "@maple/http/errors/AlertIncidentNotFoundError"
const INCIDENT_RESOLVED_TAG = "@maple/http/errors/AlertIncidentResolvedError"

/** The client decodes public ids to internal ones; print the `inc_…` form every other surface uses. */
const toIncident = (incident: V2AlertIncident) => ({
	id: Schema.encodeSync(AlertIncidentPublicId)(incident.id),
	ruleId: Schema.encodeSync(AlertRulePublicId)(incident.rule_id),
	ruleName: incident.rule_name,
	group: incident.group_label ?? incident.group_key,
	severity: incident.severity,
	status: incident.status,
	signalType: incident.signal_type,
	lastValue: incident.last_observed_value,
	threshold: incident.threshold,
	openedAt: incident.first_triggered_at,
	acknowledgedAt: incident.acknowledged_at,
	acknowledgedBy: incident.acknowledged_by?.name ?? null,
	resolvedAt: incident.resolved_at,
})
export type AlertIncidentOutput = ReturnType<typeof toIncident>

const parseId = <A>(schema: Schema.Codec<A, string>, value: string, hint: string) =>
	Schema.decodeEffect(schema)(value).pipe(
		Effect.mapError(() => new CliUsageError({ message: `${value} is not a valid id`, hint })),
	)

export const listAlertIncidents = (
	client: MapleV2Client,
	p: {
		status: "open" | "resolved" | "all"
		pagedMe: boolean
		rule: Option.Option<string>
		limit: number
		cursor: Option.Option<string>
	},
) =>
	Effect.gen(function* () {
		const rule = yield* Effect.transposeOption(
			Option.map(p.rule, (id) =>
				parseId(AlertRulePublicId, id, "pass the rule's alrt_ id, as `maple incidents` prints it"),
			),
		)
		const page = yield* client.alertIncidents.list({
			query: {
				limit: clampListLimit(p.limit),
				status: p.status === "all" ? undefined : p.status,
				paged: p.pagedMe ? "me" : undefined,
				rule_id: Option.getOrUndefined(rule),
				cursor: Option.getOrUndefined(p.cursor),
			},
		})
		return { incidents: Arr.map(page.data, toIncident), nextCursor: page.next_cursor }
	})

export const respondToAlertIncident = (
	client: MapleV2Client,
	p: { id: string; action: "acknowledge" | "unacknowledge" | "resolve" },
) =>
	Effect.gen(function* () {
		const id = yield* parseId(AlertIncidentPublicId, p.id, "find the id with `maple incidents`")
		const incident = yield* client.alertIncidents[p.action]({ params: { id } })
		return toIncident(incident)
	}).pipe(
		Effect.catchIf(isV2ErrorTagged(INCIDENT_NOT_FOUND_TAG), () =>
			Effect.fail(
				new CliNotFoundError({
					message: `incident ${p.id} not found in the workspace`,
					hint: "find the id with `maple incidents`",
				}),
			),
		),
		Effect.catchIf(isV2ErrorTagged(INCIDENT_RESOLVED_TAG), () =>
			Effect.fail(new CliUsageError({ message: `incident ${p.id} is already resolved` })),
		),
	)
