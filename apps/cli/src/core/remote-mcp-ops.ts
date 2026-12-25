// Remote implementations that go through the hosted MCP tools (see
// `mcp-client.ts`) because v2 has no resource for them. Like `remote-ops.ts`,
// each returns local mode's output type, so commands and renderers never learn
// which backend answered. Where the tool reports less than local mode, the
// missing field is left empty rather than invented.

import { Number as Num, Effect, Option, Schema, Array as Arr, String as Str } from "effect"
import { TraceId } from "@maple/domain"
import type { TracesMetric } from "@maple/domain/query-engine"
import type {
	AttributeKeyResult,
	AttributeValueResult,
	ErrorDetailOutput,
	FindSlowTracesOutput,
	MineLogPatternsOutput,
	CompareLogPatternsOutput,
	SearchLogsOutput,
	MetricExemplarsResult,
	SearchTracesOutput,
	ServiceHealthOutput,
	SpanResult,
} from "@maple/query-engine/observability"
import { encodeJson } from "@maple/local-server/json"
import type { CompareRow, ErrorRow } from "../lib/views"
import type { MapleMcpClient, McpToolOutput } from "./mcp-client"
import type { Range } from "./time"

const window = (range: Range) => ({ start_time: range.startTime, end_time: range.endTime })

const toTimeRange = (r: { readonly start: string; readonly end: string }) => ({
	startTime: r.start,
	endTime: r.end,
})

const decodeTraceId = Schema.decodeUnknownSync(TraceId)

/** The MCP log tools take OTel's `WARN` only; the CLI also accepts `WARNING`. */
const mcpSeverity = (severity: string) => (severity === "WARNING" ? "WARN" : severity)

type TraceSummary = McpToolOutput<"search_traces">["traces"][number]

/**
 * A tool's trace summary as local mode's span row. The tools report error-or-not
 * rather than the status code, and no span id; those stay empty.
 */
const summaryToSpan = (t: TraceSummary): SpanResult => ({
	traceId: decodeTraceId(t.traceId),
	spanId: null,
	spanName: t.rootSpanName,
	serviceName: t.services[0] ?? "",
	durationMs: t.durationMs,
	statusCode: t.hasError ? "Error" : "",
	statusMessage: t.errorMessage ?? "",
	attributes: {},
	resourceAttributes: t.resourceAttributes ?? {},
	timestamp: t.startTime ?? "",
})

export const findErrors = (
	mcp: MapleMcpClient,
	p: {
		range: Range
		service: Option.Option<string>
		environment: Option.Option<string>
		limit: number
	},
) =>
	Effect.map(
		mcp.call("find_errors", {
			...window(p.range),
			service: Option.getOrUndefined(p.service),
			environment: Option.getOrUndefined(p.environment),
			limit: p.limit,
		}),
		// The tool counts affected services but does not name one; a --service
		// filter is the only name known for certain.
		(out) =>
			Arr.map(out.errors, (e): ErrorRow =>
				Option.match(p.service, {
					onNone: () => e,
					onSome: (serviceName) => ({ ...e, serviceName }),
				}),
			),
	)

export const errorDetail = (
	mcp: MapleMcpClient,
	p: { fingerprintHash: string; range: Range; service: Option.Option<string>; limit: number },
) =>
	Effect.map(
		mcp.call("error_detail", {
			fingerprint: p.fingerprintHash,
			...window(p.range),
			service: Option.getOrUndefined(p.service),
			include_timeseries: true,
			// The tool caps sample traces at 20.
			limit: Num.ReducerMin.combine(p.limit, 20),
		}),
		(out): ErrorDetailOutput => ({
			fingerprintHash: out.fingerprintHash,
			timeRange: toTimeRange(out.timeRange),
			...Option.match(Option.fromUndefinedOr(out.error), {
				onNone: () => undefined,
				onSome: (error) => ({ error }),
			}),
			traces: Arr.map(out.traces, (t) => ({
				traceId: t.traceId,
				rootSpanName: t.rootSpanName,
				durationMs: t.durationMs,
				spanCount: t.spanCount,
				services: t.services,
				startTime: t.startTime,
				errorMessage: t.errorMessage ?? "",
				errorSpan: t.errorSpan,
				logs: t.logs,
			})),
			...Option.match(Option.fromUndefinedOr(out.timeseries), {
				onNone: () => undefined,
				onSome: (timeseries) => ({ timeseries }),
			}),
		}),
	)

export const diagnoseService = (
	mcp: MapleMcpClient,
	p: { serviceName: string; range: Range; environment: Option.Option<string> },
) =>
	Effect.map(
		mcp.call("diagnose_service", {
			service: p.serviceName,
			...window(p.range),
			environment: Option.getOrUndefined(p.environment),
		}),
		(out): ServiceHealthOutput => ({
			serviceName: out.serviceName,
			timeRange: toTimeRange(out.timeRange),
			health: out.health,
			topErrors: out.topErrors,
			recentTraces: Arr.map(out.recentTraces, (t) => ({
				traceId: t.traceId,
				rootSpanName: t.rootSpanName,
				durationMs: t.durationMs,
				hasError: t.hasError,
				...Option.match(Option.fromUndefinedOr(t.startTime), {
					onNone: () => undefined,
					onSome: (startTime) => ({ startTime }),
				}),
			})),
			recentLogs: Arr.map(out.recentLogs, (l) => ({
				timestamp: l.timestamp,
				severityText: l.severityText,
				serviceName: l.serviceName,
				body: l.body,
				traceId: l.traceId ?? "",
				spanId: l.spanId ?? "",
			})),
		}),
	)

export const findSlowTraces = (
	mcp: MapleMcpClient,
	p: {
		range: Range
		service: Option.Option<string>
		environment: Option.Option<string>
		limit: number
	},
) =>
	Effect.map(
		mcp.call("find_slow_traces", {
			...window(p.range),
			service: Option.getOrUndefined(p.service),
			environment: Option.getOrUndefined(p.environment),
			limit: p.limit,
		}),
		(out): FindSlowTracesOutput => ({
			timeRange: toTimeRange(out.timeRange),
			stats: out.stats ?? null,
			traces: Arr.map(out.traces, summaryToSpan),
		}),
	)

/** The hosted `inspect_span` tool; its output is the shape local mode builds. */
export const inspectSpan = (
	mcp: MapleMcpClient,
	p: { traceId: string; spanId: string; at: Option.Option<string> },
) =>
	mcp.call("inspect_span", {
		trace_id: p.traceId,
		span_id: p.spanId,
		timestamp: Option.getOrUndefined(p.at),
	})

/** The hosted table catalog: every table, or the named ones with their columns and notes. */
export const warehouseTables = (mcp: MapleMcpClient, p: { tables: ReadonlyArray<string> }) =>
	mcp.call("describe_warehouse_tables", { tables: p.tables.length === 0 ? undefined : p.tables })

export const ingestFreshness = (mcp: MapleMcpClient, p: { range: Range }) =>
	mcp.call("ingest_freshness", { ...window(p.range) })

/** Span-level search and numeric offsets, which `/v2/traces/search` cannot express. */
export const searchTraces = (
	mcp: MapleMcpClient,
	p: {
		range: Range
		service: Option.Option<string>
		spanName: Option.Option<string>
		hasError: boolean
		minDurationMs: Option.Option<number>
		maxDurationMs: Option.Option<number>
		httpMethod: Option.Option<string>
		attributeKey: Option.Option<string>
		attributeValue: Option.Option<string>
		environment: Option.Option<string>
		limit: number
		offset: number
	},
) =>
	Effect.map(
		mcp.call("search_traces", {
			...window(p.range),
			service: Option.getOrUndefined(p.service),
			span_name: Option.getOrUndefined(p.spanName),
			// `--span-name` is documented as a substring match.
			span_name_match: Option.isSome(p.spanName) ? "contains" : undefined,
			has_error: p.hasError ? true : undefined,
			min_duration_ms: Option.getOrUndefined(p.minDurationMs),
			max_duration_ms: Option.getOrUndefined(p.maxDurationMs),
			http_method: Option.getOrUndefined(p.httpMethod),
			attribute_key: Option.getOrUndefined(p.attributeKey),
			attribute_value: Option.getOrUndefined(p.attributeValue),
			environment: Option.getOrUndefined(p.environment),
			limit: p.limit,
			offset: p.offset,
		}),
		(out): SearchTracesOutput => ({
			timeRange: toTimeRange(out.timeRange),
			spans: Arr.map(out.traces, summaryToSpan),
			pagination: {
				offset: out.pagination?.offset ?? p.offset,
				limit: out.pagination?.limit ?? p.limit,
				hasMore: out.pagination?.hasMore ?? false,
			},
		}),
	)

/** Numeric offsets, which `/v2/logs/search` (cursor-paged) cannot seek to. */
export const searchLogs = (
	mcp: MapleMcpClient,
	p: {
		range: Range
		service: Option.Option<string>
		severity: Option.Option<string>
		search: Option.Option<string>
		traceId: Option.Option<string>
		environment: Option.Option<string>
		limit: number
		offset: number
	},
) =>
	Effect.map(
		mcp.call("search_logs", {
			...window(p.range),
			service: Option.getOrUndefined(p.service),
			severity: Option.getOrUndefined(Option.map(p.severity, mcpSeverity)),
			search: Option.getOrUndefined(p.search),
			trace_id: Option.getOrUndefined(p.traceId),
			environment: Option.getOrUndefined(p.environment),
			limit: p.limit,
			offset: p.offset,
		}),
		(out): SearchLogsOutput => ({
			timeRange: toTimeRange(out.timeRange),
			total: out.totalCount,
			logs: Arr.map(out.logs, (l) => ({ ...l, traceId: l.traceId ?? "", spanId: l.spanId ?? "" })),
			pagination: {
				offset: out.pagination?.offset ?? p.offset,
				limit: out.pagination?.limit ?? p.limit,
				hasMore: out.pagination?.hasMore ?? false,
			},
		}),
	)

export const mineLogPatterns = (
	mcp: MapleMcpClient,
	p: {
		range: Range
		service: Option.Option<string>
		severity: Option.Option<string>
		search: Option.Option<string>
		environment: Option.Option<string>
		limit: number
	},
) =>
	Effect.map(
		mcp.call("mine_log_patterns", {
			...window(p.range),
			service: Option.getOrUndefined(p.service),
			severity: Option.getOrUndefined(Option.map(p.severity, mcpSeverity)),
			search: Option.getOrUndefined(p.search),
			environment: Option.getOrUndefined(p.environment),
			limit: p.limit,
		}),
		(out): MineLogPatternsOutput => ({
			timeRange: toTimeRange(out.timeRange),
			sampleSize: out.sampleSize,
			totalSampled: out.totalSampled,
			...Option.match(Option.fromUndefinedOr(out.patternCount), {
				onNone: () => undefined,
				onSome: (patternCount) => ({ patternCount }),
			}),
			patterns: out.patterns,
		}),
	)

export const compareLogPatterns = (
	mcp: MapleMcpClient,
	p: {
		before: Range
		after: Range
		service: Option.Option<string>
		severity: Option.Option<string>
		search: Option.Option<string>
		environment: Option.Option<string>
		limit: number
	},
) =>
	Effect.map(
		mcp.call("compare_log_patterns", {
			previous_start: p.before.startTime,
			previous_end: p.before.endTime,
			current_start: p.after.startTime,
			current_end: p.after.endTime,
			service: Option.getOrUndefined(p.service),
			environment: Option.getOrUndefined(p.environment),
			severity: Option.getOrUndefined(Option.map(p.severity, mcpSeverity)),
			search: Option.getOrUndefined(p.search),
			limit: p.limit,
		}),
		(out): CompareLogPatternsOutput => {
			const side = (w: typeof out.before) => ({
				timeRange: toTimeRange(w.timeRange),
				totalLogs: w.totalLogs,
				sampled: w.sampled,
				...Option.match(Option.fromUndefinedOr(w.sampleCoverage), {
					onNone: () => undefined,
					onSome: (sampleCoverage) => ({ sampleCoverage: toTimeRange(sampleCoverage) }),
				}),
			})
			return {
				before: side(out.before),
				after: side(out.after),
				sampleSize: out.sampleSize,
				patterns: out.patterns,
				changed: out.changed,
				unchanged: out.unchanged,
			}
		},
	)

export const topOperations = (
	mcp: MapleMcpClient,
	p: { serviceName: string; metric: TracesMetric; range: Range; limit: number },
) =>
	Effect.map(
		mcp.call("get_service_top_operations", {
			service: p.serviceName,
			metric: p.metric,
			...window(p.range),
			limit: p.limit,
		}),
		(out) => out.operations,
	)

type AttrSource = "traces" | "metrics" | "services"

export const attributeKeys = (
	mcp: MapleMcpClient,
	p: {
		source: AttrSource
		scope: Option.Option<"span" | "resource">
		service: Option.Option<string>
		range: Range
		limit: number
	},
) =>
	Effect.map(
		mcp.call("explore_attributes", {
			source: p.source,
			scope: Option.getOrUndefined(p.scope),
			service: Option.getOrUndefined(p.service),
			...window(p.range),
			limit: p.limit,
		}),
		(out): ReadonlyArray<AttributeKeyResult> =>
			p.source === "services"
				? [
						...Arr.map(out.environments ?? [], (e) => ({
							key: `environment:${e.name}`,
							count: e.count,
							facetType: "environment",
						})),
						...Arr.map(out.commitShas ?? [], (c) => ({
							key: `commit_sha:${c.name}`,
							count: c.count,
							facetType: "commit_sha",
						})),
					]
				: (out.keys ?? []),
	)

export const attributeValues = (
	mcp: MapleMcpClient,
	p: {
		key: string
		source: AttrSource
		scope: Option.Option<"span" | "resource">
		service: Option.Option<string>
		range: Range
		limit: number
	},
) =>
	Effect.map(
		mcp.call("explore_attributes", {
			source: p.source,
			scope: Option.getOrUndefined(p.scope),
			key: p.key,
			service: Option.getOrUndefined(p.service),
			...window(p.range),
			limit: p.limit,
		}),
		(out): ReadonlyArray<AttributeValueResult> => out.values ?? [],
	)

/**
 * `compare_periods` reports throughput, error rate and p95 per service, summed
 * across environments. Rows are emitted only for a window the service had
 * traffic in, as local mode's are; p99 is not reported, so it is absent.
 */
export const compareServiceOverview = (
	mcp: MapleMcpClient,
	p: { current: Range; previous: Range; environment: Option.Option<string> },
) =>
	Effect.map(
		mcp.call("compare_periods", {
			current_start: p.current.startTime,
			current_end: p.current.endTime,
			previous_start: p.previous.startTime,
			previous_end: p.previous.endTime,
			environment: Option.getOrUndefined(p.environment),
		}),
		(out) =>
			Arr.flatMap(out.services, (s) =>
				Arr.flatMap(["previous", "current"] as const, (period): ReadonlyArray<CompareRow> => {
					const stats = s[period]
					if (stats.throughput <= 0) return []
					return [
						{
							period,
							serviceName: s.name,
							...Option.match(p.environment, {
								onNone: () => undefined,
								onSome: (environment) => ({ environment }),
							}),
							throughput: stats.throughput,
							errorCount: Num.round(Num.multiply(stats.errorRate, stats.throughput), 0),
							p95LatencyMs: stats.p95Ms,
						},
					]
				}),
			),
	)

export interface RawQueryResult {
	readonly rows: ReadonlyArray<Record<string, unknown>>
	/** Set when the workspace returned fewer rows than the query produced. */
	readonly truncatedFrom?: number
}

export const rawQuery = (mcp: MapleMcpClient, p: { sql: string; range: Range }) =>
	Effect.map(mcp.call("run_sql", { sql: p.sql, ...window(p.range) }), (out): RawQueryResult => ({
		rows: out.rows,
		...(out.truncated ? { truncatedFrom: out.rowCount } : undefined),
	}))

/** The hosted `query_promql` tool; its output is already the shape local mode builds. */
export const queryPromql = (
	mcp: MapleMcpClient,
	p: { query: string; range: Range; step: Option.Option<string>; instant: boolean },
) =>
	mcp.call("query_promql", {
		query: p.query,
		...window(p.range),
		step: Option.getOrUndefined(p.step),
		instant: p.instant ? true : undefined,
	})

/** The tool refuses a metric name it cannot find, so a remote answer is always `found`. */
export const metricExemplars = (
	mcp: MapleMcpClient,
	p: {
		name: string
		range: Range
		bucketSeconds: number
		service: Option.Option<string>
		environment: Option.Option<string>
		perBucket: number
		limit: number
	},
) =>
	Effect.map(
		mcp.call("get_metric_exemplars", {
			metric_name: p.name,
			...window(p.range),
			service: Option.getOrUndefined(p.service),
			environment: Option.getOrUndefined(p.environment),
			bucket_seconds: p.bucketSeconds,
			per_bucket: p.perBucket,
			limit: p.limit,
		}),
		(out): MetricExemplarsResult => ({
			_tag: "found",
			metricType: out.metricType,
			exemplars: out.exemplars,
		}),
	)

/** A `key=value` property filter as the tools' `{key, value}` entry; a bare key matches any value. */
const propertyFilter = (raw: string) =>
	Option.match(Str.indexOf("=")(raw), {
		onNone: () => ({ key: raw, mode: "exists" }),
		onSome: (at) => ({ key: Str.slice(0, at)(raw), value: Str.slice(Num.increment(at))(raw) }),
	})

export const listUsers = (
	mcp: MapleMcpClient,
	p: {
		range: Range
		search: Option.Option<string>
		errorsOnly: boolean
		groups: ReadonlyArray<string>
		properties: ReadonlyArray<string>
		limit: number
		cursor: Option.Option<string>
	},
) =>
	mcp.call("list_users", {
		...window(p.range),
		search: Option.getOrUndefined(p.search),
		has_errors: p.errorsOnly ? true : undefined,
		groups: p.groups.length === 0 ? undefined : p.groups,
		user_property_filters:
			p.properties.length === 0 ? undefined : encodeJson(Arr.map(p.properties, propertyFilter)),
		limit: p.limit,
		cursor: Option.getOrUndefined(p.cursor),
	})

export const inspectUser = (mcp: MapleMcpClient, p: { userId: string; range: Range }) =>
	mcp.call("inspect_user", { user_id: p.userId, ...window(p.range) })

export const listProductEvents = (
	mcp: MapleMcpClient,
	p: { range: Range; kind: Option.Option<string>; search: Option.Option<string>; limit: number },
) =>
	mcp.call("list_product_events", {
		...window(p.range),
		kind: Option.getOrUndefined(p.kind),
		search: Option.getOrUndefined(p.search),
		limit: p.limit,
	})

export const listMcpServers = (mcp: MapleMcpClient, p: { range: Range }) =>
	mcp.call("list_mcp_servers", { ...window(p.range) })

export const getMcpServerOverview = (
	mcp: MapleMcpClient,
	p: {
		range: Range
		service: string
		tool: Option.Option<string>
		client: Option.Option<string>
		kind: Option.Option<string>
		failingOnly: boolean
	},
) =>
	mcp.call("get_mcp_server_overview", {
		...window(p.range),
		service: p.service,
		tool: Option.getOrUndefined(p.tool),
		client: Option.getOrUndefined(p.client),
		kind: Option.getOrUndefined(p.kind),
		failing_only: p.failingOnly ? true : undefined,
	})
