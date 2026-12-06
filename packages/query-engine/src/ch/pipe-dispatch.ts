// Named-Query Registry (pipe dispatch)
//
// The single canonical mapping from a named query ("pipe") + flat params to
// compiled ClickHouse SQL. This is NOT a legacy Tinybird shim — it is the
// registry that backs `WarehouseExecutor.query(pipe, …)`, making the executor
// portable across backends (managed ClickHouse via the API, and chDB-local via
// the CLI). The pipe names are the cross-binary wire contract defined in
// `@maple/domain/warehouse-queries` (`warehouseQueries`); keep it additive.
//
// Note: the flat snake_case param shape here is the wire format the CLI sends.
// It is deliberately distinct from the structured camelCase `QuerySpec` filters
// consumed by `QueryEngineService` — same output opts, different input formats,
// so the two adapters are not duplicates.

import * as Datasources from "@maple/domain/tinybird/datasources"
import {
	AttributeFilter,
	TRACES_NUMERIC_AGGREGATION_FNS,
	type TracesMetric,
	type MetricType,
	type TracesNumericAggregation,
} from "@maple/domain/query-engine"
import { DEFAULT_ERROR_NAMESPACE_PREFIX, UNEXPECTED_IDENTITY_MARKERS } from "./queries/errors"
import type { OrgId } from "@maple/domain"
import {
	compile,
	compileUnion,
	QueryBuilderError,
	type CompiledQuery,
} from "@maple-dev/effect-orm/clickhouse"
import { compilePeriodCompare } from "./period-compare"
import { Array as A, type DateTime, Effect, Match, Option, Result, Schema, String as Str } from "effect"
import type * as CH from "@maple-dev/effect-orm/expr"
import { formatWarehouseDateTime, parseUtc, parseWarehouseDateTime } from "../datetime"
import { exactDateTime64 } from "./tables"
import {
	attributeIndexMode,
	baselineWarehouseCapabilities,
	hasWarehouseTable,
	logBodySearchMode,
	type WarehouseCapabilities,
} from "../capabilities"
import {
	attributeKeysQuery,
	metricAttributeValuesQuery,
	metricScopedAttributeKeysQuery,
	metricScopedAttributeValuesQuery,
	resourceAttributeValuesQuery,
	spanAttributeValuesQuery,
	serviceScopedAttributeKeysQuery,
	serviceScopedAttributeValuesQuery,
} from "./queries/attribute-keys"
import {
	errorDetailTracesQuery,
	errorIssueEnvironmentsQuery,
	errorIssueSampleTracesQuery,
	errorIssueTimeseriesQuery,
	errorIssuesQuery,
	errorsByTypeQuery,
	errorsFacetsQuery,
	errorsSummaryQuery,
	errorsTimeseriesQuery,
	spanHierarchyQuery,
	tracesDurationStatsQuery,
	tracesFacetsQuery,
} from "./queries/errors"
import { errorRateByServiceQuery, logsCountQuery, logsFacetsQuery, logsListQuery } from "./queries/logs"
import { listMetricsQuery, metricsSummaryQuery } from "./queries/metrics"
import { serviceDependenciesSQL } from "./queries/service-map"
import {
	serviceApdexTimeseriesQuery,
	serviceOverviewQuery,
	serviceOverviewRowSchema,
	serviceReleasesTimelineQuery,
	servicesFacetsQuery,
	serviceUsageQuery,
	serviceUsageRowSchema,
} from "./queries/services"
import {
	isRollupTopOperationsMetric,
	topOperationsQuery,
	topOperationsRollupQuery,
} from "./queries/top-operations"
import {
	slowTracesQuery,
	spanSearchQuery,
	tracesBreakdownQuery,
	tracesRootListQuery,
	tracesTimeseriesQuery,
	type TracesBreakdownOpts,
	type TracesTimeseriesOpts,
} from "./queries/traces"

export type PipeCompiledQuery = CompiledQuery<unknown>

type PipeParams = Record<string, unknown> & { org_id: OrgId }

/** A wire param as text; an array joins with `,` the way `String()` did. An object has no text form. */
const paramText = (value: unknown): string | undefined => {
	if (value === null || value === undefined) return undefined
	if (typeof value === "string") return value
	if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint")
		return value.toString()
	if (A.isArray(value))
		return A.join(
			A.map(value, (item: unknown) => paramText(item) ?? ""),
			",",
		)
	return undefined
}

// Comma-separated param to its non-empty parts.
const splitCsv = (value: string | undefined): Array<string> | undefined =>
	value === undefined ? undefined : A.filter(Str.split(",")(value), Str.isNonEmpty)

/**
 * Erase the specific output type for the generic pipe dispatcher.
 *
 * Compilation is Effect-returning now, so this carries the effect rather than
 * the value — which is what lets every `Match.when` arm below stay a
 * one-expression `eraseType(compile(...))`.
 */
function eraseType<T>(compiled: Effect.Effect<CompiledQuery<T>, QueryBuilderError>): PipeCompiled {
	return compiled
}

type PipeCompiled = Effect.Effect<PipeCompiledQuery, QueryBuilderError>

const METRIC_TYPES: ReadonlySet<string> = new Set(["sum", "gauge", "histogram", "exponential_histogram"])

const DEFAULT_PIPE_WINDOW_MS = 24 * 60 * 60 * 1000
const MAX_PIPE_LIMIT = 10_000
const MAX_PIPE_OFFSET = 100_000
const MAX_PIPE_BUCKET_SECONDS = 86_400 * 30
const MAX_PIPE_APDEX_MS = 3_600_000

const decodeAttributeFilters = Schema.decodeUnknownOption(Schema.Array(AttributeFilter))

function parseMetricType(value: string | undefined): MetricType | undefined {
	return value != null && METRIC_TYPES.has(value) ? (value as MetricType) : undefined
}

/**
 * Compiles a named pipe + params into a SQL string.
 * Returns undefined for unknown pipes (caller should handle gracefully).
 */
/**
 * Lower a named pipe + wire params to SQL.
 *
 * Effect-returning: the params come off the wire, so a value the query cannot
 * encode is a condition the caller can report rather than a crash. This is the
 * path where the typed failure earns its keep — every other compile in the
 * product is built from Maple's own definitions.
 */
export function compilePipeQuery(
	pipe: string,
	params: PipeParams,
	capabilities: WarehouseCapabilities = baselineWarehouseCapabilities(),
): PipeCompiled | undefined {
	const orgId = params.org_id
	const str = (key: string) => paramText(params[key])
	// Default omitted bounds to a bounded 24-hour window rather than a multi-decade full scan.
	const rawStartTime = str("start_time")
	const rawEndTime = str("end_time")
	let startTime: string
	let endTime: string
	if (rawStartTime !== undefined && rawEndTime !== undefined) {
		startTime = rawStartTime
		endTime = rawEndTime
	} else if (rawEndTime !== undefined) {
		endTime = rawEndTime
		const parsedEnd = parseWarehouseDateTime(rawEndTime)
		startTime = formatWarehouseDateTime(
			(Number.isNaN(parsedEnd) ? Date.now() : parsedEnd) - DEFAULT_PIPE_WINDOW_MS,
		)
	} else if (rawStartTime !== undefined) {
		const nowMs = Date.now()
		const parsedStart = parseWarehouseDateTime(rawStartTime)
		const floorMs = nowMs - DEFAULT_PIPE_WINDOW_MS
		endTime = formatWarehouseDateTime(nowMs)
		startTime =
			Number.isNaN(parsedStart) || parsedStart >= floorMs
				? rawStartTime
				: formatWarehouseDateTime(floorMs)
	} else {
		const nowMs = Date.now()
		endTime = formatWarehouseDateTime(nowMs)
		startTime = formatWarehouseDateTime(nowMs - DEFAULT_PIPE_WINDOW_MS)
	}

	let paramError: QueryBuilderError | undefined
	const recordParamError = (message: string) => {
		paramError ??= new QueryBuilderError({ code: "InvalidLiteral", message })
	}

	const parseParamNumber = (key: string): number | undefined => {
		const raw = params[key]
		if (raw == null || raw === "") return undefined
		if (typeof raw === "number") return raw
		if (typeof raw === "string") {
			const trimmed = Str.trim(raw)
			return trimmed === "" ? undefined : Number(trimmed)
		}
		return Number.NaN
	}

	function validatedInt(
		key: string,
		opts: { readonly min: number; readonly max?: number; readonly allowFloat?: boolean },
	): number | undefined
	function validatedInt(
		key: string,
		opts: { readonly min: number; readonly max?: number; readonly allowFloat?: boolean },
		def: number,
	): number
	function validatedInt(
		key: string,
		opts: { readonly min: number; readonly max?: number; readonly allowFloat?: boolean },
		def?: number,
	): number | undefined {
		const parsed = parseParamNumber(key)
		if (parsed === undefined) return def
		if (
			!Number.isFinite(parsed) ||
			(!opts.allowFloat && !Number.isInteger(parsed)) ||
			parsed < opts.min
		) {
			recordParamError(
				`pipe \`${pipe}\` param \`${key}\` must be ${opts.allowFloat ? "a finite number" : "an integer"} >= ${opts.min}`,
			)
			return def
		}
		return opts.max === undefined ? parsed : Math.min(parsed, opts.max)
	}

	const limitParam = (def: number) => validatedInt("limit", { min: 1, max: MAX_PIPE_LIMIT }, def)
	const offsetParam = (def: number) => validatedInt("offset", { min: 0, max: MAX_PIPE_OFFSET }, def)
	const bucketSecondsParam = (def: number) =>
		validatedInt("bucket_seconds", { min: 1, max: MAX_PIPE_BUCKET_SECONDS }, def)
	const minDurationParam = () => validatedInt("min_duration_ms", { min: 0, allowFloat: true })
	const maxDurationParam = () => validatedInt("max_duration_ms", { min: 0, allowFloat: true })
	const minSeverityParam = () => validatedInt("min_severity", { min: 0, max: 24 })
	const apdexThresholdParam = (def: number) =>
		validatedInt("apdex_threshold_ms", { min: 1, max: MAX_PIPE_APDEX_MS, allowFloat: true }, def)

	const attributeFilterArrayParam = (
		key: "attribute_filters" | "resource_attribute_filters",
	): ReadonlyArray<AttributeFilter> | undefined => {
		const raw = params[key]
		if (raw == null) return undefined
		const decoded = decodeAttributeFilters(raw)
		if (Option.isNone(decoded)) {
			recordParamError(`pipe \`${pipe}\` param \`${key}\` must be an array of valid attribute filters`)
			return undefined
		}
		return decoded.value
	}

	/**
	 * Compiles with a param the pipe cannot run without, or fails before compiling.
	 * No stand-in value: `""` reads as "no filter", and any other string could match.
	 */
	const withParam = (key: string, f: (value: string) => PipeCompiled): PipeCompiled => {
		const value = str(key)
		return value === undefined
			? Effect.fail(
					new QueryBuilderError({
						code: "UnresolvedParam",
						message: `pipe \`${pipe}\` requires \`${key}\``,
					}),
				)
			: f(value)
	}
	const bool = (key: string) => params[key] === true || params[key] === "1" || params[key] === "true"
	// `has_error` feeds a tri-state filter where `false` means "exclude errors";
	// the pipe flag only ever asks for errors, so absent or falsy means no filter.
	const hasError = errorsOnlyParam(str("has_error"))
	// The span listings honour an explicit `false` too: only spans that did not error.
	const spanListHasError = hasErrorFilterParam(str("has_error"))

	/** A single-valued param as the one-element list the query filters take. */
	const strList = (key: string): string[] | undefined => {
		const value = str(key)
		return value === undefined ? undefined : [value]
	}

	/** An `equals` attribute filter, present only when its key param is. */
	const equalsFilter = (keyParam: string, valueParam: string) => {
		const key = str(keyParam)
		return key === undefined ? undefined : [{ key, value: str(valueParam), mode: "equals" as const }]
	}

	// `http_method` is an equality filter on the `http.method` span attribute.
	const withHttpMethod = (filters: ReadonlyArray<AttributeFilter> | undefined) => {
		const httpMethod = str("http_method")
		return httpMethod === undefined
			? filters
			: [...(filters ?? []), { key: "http.method", value: httpMethod, mode: "equals" as const }]
	}

	// Kept in four groups because Pipeable.pipe's typed overloads stop at 20 transformations.
	// oxlint-disable-next-line effecttsgo/unnecessary-pipe-chain
	const compiled = Match.value(pipe)
		.pipe(
			Match.when("list_traces", () => {
				const limit = limitParam(100)
				const offset = offsetParam(0)
				const minDurationMs = minDurationParam()
				const maxDurationMs = maxDurationParam()
				return eraseType(
					Effect.flatMap(pipeCursor(str("cursor")), (cursor) =>
						compile(
							tracesRootListQuery({
								attributeIndexMode: attributeIndexMode(capabilities, "traces"),
								limit,
								offset,
								cursor,
								serviceName: str("service"),
								spanName: str("span_name"),
								errorsOnly: spanListHasError,
								minDurationMs,
								maxDurationMs,
								environments: strList("deployment_env"),
								traceId: str("trace_id"),
								matchModes: {
									serviceName:
										str("service_match_mode") === "contains" ? "contains" : undefined,
									spanName:
										str("span_name_match_mode") === "contains" ? "contains" : undefined,
									deploymentEnv:
										str("deployment_env_match_mode") === "contains"
											? "contains"
											: undefined,
								},
								attributeFilters: withHttpMethod(
									equalsFilter("attribute_filter_key", "attribute_filter_value"),
								),
								resourceAttributeFilters: equalsFilter(
									"resource_filter_key",
									"resource_filter_value",
								),
							}),
							{ orgId, startTime, endTime },
						),
					),
				)
			}),
			Match.when("span_hierarchy", () =>
				withParam("trace_id", (traceId) => {
					// Caller may pass `start_time` / `end_time` (typically a tight ±1h
					// window around the parent span timestamp). Without them, the query
					// scans the full retention window — present for correctness, but
					// strongly recommended.
					const narrowByTime = params.start_time != null && params.end_time != null
					return eraseType(
						compile(
							spanHierarchyQuery({
								traceId,
								spanId: str("span_id"),
								narrowByTime,
							}),
							narrowByTime ? { orgId, startTime, endTime } : { orgId },
						),
					)
				}),
			),
			Match.when("traces_duration_stats", () =>
				eraseType(
					compile(
						tracesDurationStatsQuery({
							// The pipe surface has no missing-table retry, so it keeps the raw read.
							rawOnly: true,
							serviceName: str("service"),
							spanName: str("span_name"),
							hasError,
							minDurationMs: minDurationParam(),
							maxDurationMs: maxDurationParam(),
							httpMethod: str("http_method"),
							httpStatusCode: str("http_status_code"),
							deploymentEnv: str("deployment_env"),
							matchModes: {
								serviceName:
									str("service_match_mode") === "contains" ? "contains" : undefined,
								spanName: str("span_name_match_mode") === "contains" ? "contains" : undefined,
								deploymentEnv:
									str("deployment_env_match_mode") === "contains" ? "contains" : undefined,
							},
						}),
						{ orgId, startTime, endTime },
					),
				),
			),
			Match.when("traces_facets", () =>
				eraseType(
					compileUnion(
						tracesFacetsQuery({
							// The pipe surface has no missing-table retry, so it keeps the raw read.
							rawOnly: true,
							serviceName: str("service"),
							spanName: str("span_name"),
							hasError,
							minDurationMs: minDurationParam(),
							maxDurationMs: maxDurationParam(),
							httpMethod: str("http_method"),
							httpStatusCode: str("http_status_code"),
							deploymentEnv: str("deployment_env"),
							matchModes: {
								serviceName:
									str("service_match_mode") === "contains" ? "contains" : undefined,
								spanName: str("span_name_match_mode") === "contains" ? "contains" : undefined,
								deploymentEnv:
									str("deployment_env_match_mode") === "contains" ? "contains" : undefined,
							},
							attributeFilterKey: str("attribute_filter_key"),
							attributeFilterValue: str("attribute_filter_value"),
							attributeFilterValueMatchMode:
								str("attribute_filter_value_match_mode") === "contains"
									? "contains"
									: undefined,
							resourceFilterKey: str("resource_filter_key"),
							resourceFilterValue: str("resource_filter_value"),
							resourceFilterValueMatchMode:
								str("resource_filter_value_match_mode") === "contains"
									? "contains"
									: undefined,
						}),
						{ orgId, startTime, endTime },
					),
				),
			),
			Match.when("list_logs", () =>
				eraseType(
					compile(
						logsListQuery({
							attributeIndexMode: attributeIndexMode(capabilities, "logs"),
							bodySearchMode: logBodySearchMode(capabilities),
							serviceName: str("service"),
							severity: str("severity"),
							minSeverity: minSeverityParam(),
							traceId: str("trace_id"),
							spanId: str("span_id"),
							cursor: str("cursor"),
							search: str("search"),
							limit: limitParam(50),
							offset: offsetParam(0),
							order: str("order") === "asc" ? "asc" : undefined,
							environments: strList("deployment_env"),
							matchModes:
								str("deployment_env_match_mode") === "contains"
									? { deploymentEnv: "contains" }
									: undefined,
						}),
						{ orgId, startTime, endTime },
					),
				),
			),
			Match.when("logs_count", () =>
				eraseType(
					compile(
						logsCountQuery({
							attributeIndexMode: attributeIndexMode(capabilities, "logs"),
							bodySearchMode: logBodySearchMode(capabilities),
							serviceName: str("service"),
							severity: str("severity"),
							traceId: str("trace_id"),
							spanId: str("span_id"),
							search: str("search"),
							environments: strList("deployment_env"),
							matchModes:
								str("deployment_env_match_mode") === "contains"
									? { deploymentEnv: "contains" }
									: undefined,
						}),
						{ orgId, startTime, endTime },
					),
				),
			),
			Match.when("logs_facets", () =>
				eraseType(
					compileUnion(
						logsFacetsQuery({
							serviceName: str("service"),
							severity: str("severity"),
							environments: strList("deployment_env"),
							matchModes:
								str("deployment_env_match_mode") === "contains"
									? { deploymentEnv: "contains" }
									: undefined,
						}),
						{ orgId, startTime, endTime },
					),
				),
			),
			Match.when("error_rate_by_service", () =>
				eraseType(compile(errorRateByServiceQuery(), { orgId, startTime, endTime })),
			),
		)
		.pipe(
			Match.when("service_overview", () =>
				eraseType(
					compile(
						serviceOverviewQuery({
							environments: splitCsv(str("environments")),
							namespaces: splitCsv(str("namespaces")),
							commitShas: splitCsv(str("commit_shas")),
						}),
						{ orgId, startTime, endTime },
					),
				),
			),
			Match.when("service_overview_compare", () =>
				eraseType(
					compilePeriodCompare(
						serviceOverviewQuery({
							environments: splitCsv(str("environments")),
							namespaces: splitCsv(str("namespaces")),
							commitShas: splitCsv(str("commit_shas")),
						}),
						{
							orgId,
							currentStart: str("current_start_time") ?? startTime,
							currentEnd: str("current_end_time") ?? endTime,
							previousStart: str("previous_start_time") ?? startTime,
							previousEnd: str("previous_end_time") ?? endTime,
						},
						serviceOverviewRowSchema,
					),
				),
			),
			Match.when("services_facets", () =>
				eraseType(compileUnion(servicesFacetsQuery(), { orgId, startTime, endTime })),
			),
			Match.when("service_releases_timeline", () =>
				withParam("service_name", (serviceName) => {
					const bucketSeconds = bucketSecondsParam(300)
					return eraseType(
						compile(
							serviceReleasesTimelineQuery({
								serviceName,
								bucketSeconds,
							}),
							{ orgId, startTime, endTime, bucketSeconds },
						),
					)
				}),
			),
			Match.when("service_apdex_time_series", () =>
				withParam("service_name", (serviceName) => {
					const bucketSeconds = bucketSecondsParam(60)
					return eraseType(
						compile(
							serviceApdexTimeseriesQuery({
								serviceName,
								environments: strList("deployment_env"),
								apdexThresholdMs: apdexThresholdParam(500),
								bucketSeconds,
							}),
							{ orgId, startTime, endTime, bucketSeconds },
						),
					)
				}),
			),
			Match.when("get_service_usage", () =>
				eraseType(
					compile(
						serviceUsageQuery({
							serviceName: str("service"),
							serviceNames: splitCsv(str("services")),
						}),
						{ orgId, startTime, endTime },
					),
				),
			),
			Match.when("get_service_usage_compare", () =>
				eraseType(
					compilePeriodCompare(
						serviceUsageQuery({
							serviceName: str("service"),
							serviceNames: splitCsv(str("services")),
						}),
						{
							orgId,
							currentStart: str("current_start_time") ?? startTime,
							currentEnd: str("current_end_time") ?? endTime,
							previousStart: str("previous_start_time") ?? startTime,
							previousEnd: str("previous_end_time") ?? endTime,
						},
						serviceUsageRowSchema,
					),
				),
			),
			Match.when("service_dependencies", () =>
				eraseType(
					serviceDependenciesSQL(
						{ deploymentEnv: str("deployment_env") },
						{ orgId, startTime, endTime },
					),
				),
			),
		)
		.pipe(
			Match.when("errors_by_type", () =>
				eraseType(
					compile(
						errorsByTypeQuery({
							rootOnly: bool("root_only"),
							services: splitCsv(str("services")),
							deploymentEnvs: splitCsv(str("deployment_envs")),
							fingerprintHashes: splitCsv(str("fingerprint_hashes")),
							unexpectedIdentity:
								str("identity") === "unexpected"
									? {
											namespacePrefix:
												str("namespace_prefix") ?? DEFAULT_ERROR_NAMESPACE_PREFIX,
											markerLabels: UNEXPECTED_IDENTITY_MARKERS,
										}
									: undefined,
							limit: limitParam(50),
						}),
						{ orgId, startTime, endTime },
					),
				),
			),
			Match.when("errors_timeseries", () =>
				withParam("fingerprint_hash", (fingerprintHash) =>
					eraseType(
						compile(
							errorsTimeseriesQuery({
								fingerprintHash,
								services: splitCsv(str("services")),
							}),
							{ orgId, startTime, endTime, bucketSeconds: bucketSecondsParam(3600) },
						),
					),
				),
			),
			Match.when("errors_facets", () =>
				eraseType(
					compileUnion(
						errorsFacetsQuery({
							rootOnly: bool("root_only"),
							services: splitCsv(str("services")),
							deploymentEnvs: splitCsv(str("deployment_envs")),
							fingerprintHashes: splitCsv(str("fingerprint_hashes")),
						}),
						{ orgId, startTime, endTime },
					),
				),
			),
			Match.when("errors_summary", () =>
				eraseType(
					compile(
						errorsSummaryQuery({
							rootOnly: bool("root_only"),
							services: splitCsv(str("services")),
							deploymentEnvs: splitCsv(str("deployment_envs")),
							fingerprintHashes: splitCsv(str("fingerprint_hashes")),
						}),
						{ orgId, startTime, endTime },
					),
				),
			),
			Match.when("error_detail_traces", () =>
				withParam("fingerprint_hash", (fingerprintHash) =>
					eraseType(
						compile(
							errorDetailTracesQuery({
								fingerprintHash,
								rootOnly: bool("root_only"),
								services: splitCsv(str("services")),
								limit: limitParam(10),
							}),
							{ orgId, startTime, endTime },
						),
					),
				),
			),
			Match.when("error_issues", () =>
				eraseType(
					compile(
						errorIssuesQuery({
							services: splitCsv(str("services")),
							deploymentEnvs: splitCsv(str("deployment_envs")),
							fingerprintHashes: splitCsv(str("fingerprint_hashes")),
							exceptionTypes: splitCsv(str("exception_types")),
							limit: limitParam(50),
						}),
						{ orgId, startTime, endTime },
					),
				),
			),
			Match.when("error_issue_timeseries", () =>
				withParam("fingerprint_hash", (fingerprintHash) =>
					eraseType(
						compile(errorIssueTimeseriesQuery({ fingerprintHashes: [fingerprintHash] }), {
							orgId,
							startTime,
							endTime,
							bucketSeconds: bucketSecondsParam(3600),
						}),
					),
				),
			),
			Match.when("error_issue_sample_traces", () =>
				withParam("fingerprint_hash", (fingerprintHash) =>
					eraseType(
						compile(
							// No `UserId`: the pipe has no fallback for a cluster without migration 0057.
							errorIssueSampleTracesQuery({
								fingerprintHashes: [fingerprintHash],
								limit: limitParam(25),
								withUserId: false,
							}),
							{
								orgId,
								startTime,
								endTime,
							},
						),
					),
				),
			),
			Match.when("error_issue_environments", () =>
				withParam("fingerprint_hash", (fingerprintHash) =>
					eraseType(
						compile(
							errorIssueEnvironmentsQuery({
								fingerprintHashes: [fingerprintHash],
								limit: limitParam(20),
							}),
							{
								orgId,
								startTime,
								endTime,
							},
						),
					),
				),
			),
			Match.when("list_metrics", () =>
				eraseType(
					compile(
						listMetricsQuery({
							serviceName: str("service"),
							metricType: str("metric_type"),
							search: str("search"),
							limit: limitParam(100),
							offset: offsetParam(0),
						}),
						{ orgId, startTime, endTime },
					),
				),
			),
			Match.when("metrics_summary", () =>
				eraseType(
					compile(metricsSummaryQuery({ serviceName: str("service") }), {
						orgId,
						startTime,
						endTime,
					}),
				),
			),
		)
		.pipe(
			Match.when("span_attribute_keys", () => {
				// The hourly rollup has no ServiceName; a service filter reads raw spans.
				const serviceName = str("service_name")
				if (serviceName) {
					return eraseType(
						compile(serviceScopedAttributeKeysQuery({ scope: "span", limit: limitParam(200) }), {
							orgId,
							startTime,
							endTime,
							serviceName,
						}),
					)
				}
				return eraseType(
					compile(attributeKeysQuery({ scope: "span", limit: limitParam(200) }), {
						orgId,
						startTime,
						endTime,
					}),
				)
			}),
			Match.when("resource_attribute_keys", () => {
				// The hourly rollup has no ServiceName; a service filter reads raw spans.
				const serviceName = str("service_name")
				if (serviceName) {
					return eraseType(
						compile(
							serviceScopedAttributeKeysQuery({ scope: "resource", limit: limitParam(200) }),
							{
								orgId,
								startTime,
								endTime,
								serviceName,
							},
						),
					)
				}
				return eraseType(
					compile(attributeKeysQuery({ scope: "resource", limit: limitParam(200) }), {
						orgId,
						startTime,
						endTime,
					}),
				)
			}),
			Match.when("metric_attribute_keys", () => {
				// Optional per-metric scoping: reads the raw metric table (the hourly
				// rollup carries no MetricName column).
				const metricName = str("metric_name")
				const metricType = parseMetricType(str("metric_type"))
				if (metricName && metricType) {
					return eraseType(
						compile(
							metricScopedAttributeKeysQuery({
								metricType,
								serviceName: str("service_name"),
								limit: limitParam(200),
							}),
							{ orgId, startTime, endTime, metricName },
						),
					)
				}
				return eraseType(
					compile(attributeKeysQuery({ scope: "metric", limit: limitParam(200) }), {
						orgId,
						startTime,
						endTime,
					}),
				)
			}),
			Match.when("span_attribute_values", () =>
				withParam("attribute_key", (attributeKey) => {
					const serviceName = str("service_name")
					if (serviceName) {
						return eraseType(
							compile(
								serviceScopedAttributeValuesQuery({
									scope: "span",
									attributeKey,
									limit: limitParam(50),
								}),
								{ orgId, startTime, endTime, serviceName },
							),
						)
					}
					return eraseType(
						compile(
							spanAttributeValuesQuery({
								attributeKey,
								limit: limitParam(50),
							}),
							{ orgId, startTime, endTime },
						),
					)
				}),
			),
			Match.when("resource_attribute_values", () =>
				withParam("attribute_key", (attributeKey) => {
					const serviceName = str("service_name")
					if (serviceName) {
						return eraseType(
							compile(
								serviceScopedAttributeValuesQuery({
									scope: "resource",
									attributeKey,
									limit: limitParam(50),
								}),
								{ orgId, startTime, endTime, serviceName },
							),
						)
					}
					return eraseType(
						compile(
							resourceAttributeValuesQuery({
								attributeKey,
								limit: limitParam(50),
							}),
							{ orgId, startTime, endTime },
						),
					)
				}),
			),
			Match.when("metric_attribute_values", () =>
				withParam("attribute_key", (attributeKey) => {
					const metricName = str("metric_name")
					const metricType = parseMetricType(str("metric_type"))
					if (metricName && metricType) {
						return eraseType(
							compile(
								metricScopedAttributeValuesQuery({
									metricType,
									serviceName: str("service_name"),
									attributeKey,
									limit: limitParam(50),
								}),
								{ orgId, startTime, endTime, metricName },
							),
						)
					}
					return eraseType(
						compile(
							metricAttributeValuesQuery({
								attributeKey,
								limit: limitParam(50),
							}),
							{ orgId, startTime, endTime },
						),
					)
				}),
			),
			Match.when("custom_traces_timeseries", () => {
				const tsOpts = {
					...pipeParamsToTracesTimeseriesOpts(params, apdexThresholdParam),
					attributeIndexMode: attributeIndexMode(capabilities, "traces"),
				}
				return eraseType(
					compile(tracesTimeseriesQuery(tsOpts), {
						orgId,
						startTime,
						endTime,
						bucketSeconds: bucketSecondsParam(60),
					}),
				)
			}),
			Match.when("custom_traces_breakdown", () => {
				const bdOpts = {
					...pipeParamsToTracesBreakdownOpts(params, limitParam, apdexThresholdParam),
					attributeIndexMode: attributeIndexMode(capabilities, "traces"),
				}
				return eraseType(compile(tracesBreakdownQuery(bdOpts), { orgId, startTime, endTime }))
			}),
			Match.when("top_operations", () => {
				const metric = (str("metric") ?? "count") as TracesMetric
				const serviceName = str("service_name") ?? ""
				const limit = limitParam(20)
				const environment = str("deployment_env") ?? str("environment")
				// The rollups answer every metric but apdex; a cluster without them reads raw spans,
				// as does an empty service name, which the raw edge branch would not filter on.
				return isRollupTopOperationsMetric(metric) &&
					serviceName !== "" &&
					str("raw_only") !== "1" &&
					hasWarehouseTable(capabilities, Datasources.serviceOperationsMinutely) &&
					hasWarehouseTable(capabilities, Datasources.serviceOperationsHourly)
					? eraseType(
							compile(topOperationsRollupQuery({ metric, serviceName, limit, environment }), {
								orgId,
								startTime,
								endTime,
							}),
						)
					: eraseType(
							compile(topOperationsQuery({ metric, limit, environment }), {
								orgId,
								startTime,
								endTime,
								serviceName,
							}),
						)
			}),
			Match.when("slow_traces", () =>
				eraseType(
					compile(
						slowTracesQuery({
							service: str("service"),
							environment: str("deployment_env") ?? str("environment"),
							limit: limitParam(10),
						}),
						{ orgId, startTime, endTime },
					),
				),
			),
			Match.when("span_search", () => {
				const httpMethod = str("http_method")
				const passedFilters = attributeFilterArrayParam("attribute_filters")
				// `--http-method` is just an equality filter on the `http.method`
				// span attribute, so fold it into the attribute-filter list.
				const attributeFilters: ReadonlyArray<AttributeFilter> | undefined = httpMethod
					? [...(passedFilters ?? []), { key: "http.method", value: httpMethod, mode: "equals" }]
					: passedFilters
				return eraseType(
					compile(
						spanSearchQuery({
							serviceName: str("service"),
							spanName: str("span_name"),
							matchModes:
								str("span_name_match_mode") === "contains"
									? { spanName: "contains" }
									: undefined,
							errorsOnly: spanListHasError,
							minDurationMs: minDurationParam(),
							maxDurationMs: maxDurationParam(),
							environments: strList("deployment_env"),
							attributeFilters,
							resourceAttributeFilters: attributeFilterArrayParam("resource_attribute_filters"),
							traceId: str("trace_id"),
							limit: limitParam(20),
							offset: offsetParam(0),
						}),
						{ orgId, startTime, endTime },
					),
				)
			}),
			Match.orElse(() => undefined),
		)

	if (compiled === undefined) return undefined
	if (paramError !== undefined) return Effect.fail(paramError)
	return compiled
}

/**
 * A keyset cursor off the wire. An unparseable one is invalid input: reading
 * it as absent would silently restart paging at the first page. A wire-form
 * cursor keeps its nanoseconds, so rows sharing the boundary millisecond are
 * not skipped.
 */
const pipeCursor = (
	raw: string | undefined,
): Effect.Effect<DateTime.Utc | CH.Expr<DateTime.Utc> | undefined, QueryBuilderError> =>
	raw === undefined
		? Effect.undefined
		: Option.match(parseUtc(raw), {
				onNone: () =>
					Effect.fail(
						new QueryBuilderError({
							code: "InvalidLiteral",
							message: `cursor \`${raw}\` is not a timestamp`,
						}),
					),
				onSome: (cursor) => {
					const exact = exactDateTime64(raw)
					return Effect.succeed(typeof exact === "string" ? cursor : exact)
				},
			})

// Attribute filter param helpers (numbered suffix pattern from Tinybird pipes)

const SUFFIXES = ["", "_2", "_3", "_4", "_5"] as const

interface AttrFilter {
	key: string
	value?: string | undefined
	mode: "equals" | "exists"
}

function buildAttributeFiltersFromParams(
	params: PipeParams,
	prefix: "attribute_filter" | "resource_filter",
): AttrFilter[] | undefined {
	const filters = A.filterMap(SUFFIXES, (suffix) => {
		const key = paramText(params[`${prefix}_key${suffix}`])
		if (key === undefined) return Result.failVoid
		const exists = params[`${prefix}_exists${suffix}`] === "1"
		const filter: AttrFilter = {
			key,
			value: exists ? undefined : paramText(params[`${prefix}_value${suffix}`]),
			mode: exists ? "exists" : "equals",
		}
		return Result.succeed(filter)
	})
	return filters.length > 0 ? filters : undefined
}

/**
 * `errorsOnly` is tri-state in the query layer: `true` keeps only errored spans,
 * `false` keeps only *non*-errored ones, and `undefined` applies no filter at
 * all. A pipe param is a two-state thing, so an absent `errors_only` must lower
 * to `undefined` — coercing it to `false` appends `StatusCode != 'Error'` and
 * silently drops every errored span, which makes the `errorRate` these queries
 * select (`sumIf(SampleRate, StatusCode = 'Error') / sum(SampleRate)`)
 * structurally 0 and understates every count.
 */
function errorsOnlyParam(raw: string | undefined): boolean | undefined {
	if (raw == null || raw === "" || raw === "0" || raw === "false") return undefined
	return true
}

/**
 * The full tri-state, for `list_traces` and `span_search`: an explicit `false`
 * (or `"0"`) keeps only non-errored spans; absent or empty still means no filter.
 */
function hasErrorFilterParam(raw: string | undefined): boolean | undefined {
	if (raw == null || raw === "") return undefined
	return raw !== "0" && raw !== "false"
}

/** `numeric_attribute_key` + `numeric_aggregation`; both must be present and the fn known. */
function numericAggregationParam(params: PipeParams): TracesNumericAggregation | undefined {
	const key = Str.trim(paramText(params.numeric_attribute_key) ?? "")
	const fn = A.findFirst(
		TRACES_NUMERIC_AGGREGATION_FNS,
		(candidate) => candidate === paramText(params.numeric_aggregation),
	)
	return key === "" || Option.isNone(fn) ? undefined : { key, fn: fn.value }
}

function pipeParamsToTracesTimeseriesOpts(
	params: PipeParams,
	apdexThresholdParam: (def: number) => number,
): TracesTimeseriesOpts {
	const str = (key: string) => paramText(params[key])

	const groupBy: string[] = []
	if (str("group_by_service")) groupBy.push("service")
	if (str("group_by_span_name")) groupBy.push("span_name")
	if (str("group_by_status_code")) groupBy.push("status_code")
	if (str("group_by_http_method")) groupBy.push("http_method")
	if (str("group_by_attributes")) groupBy.push("attribute")

	return {
		metric: "count",
		allMetrics: true,
		needsSampling: true,
		groupBy,
		groupByAttributeKeys: splitCsv(str("group_by_attributes")),
		apdexThresholdMs: apdexThresholdParam(500),
		serviceName: str("service_name"),
		spanName: str("span_name"),
		rootOnly: !!str("root_only"),

		errorsOnly: errorsOnlyParam(str("errors_only")),
		environments: splitCsv(str("environments")),
		namespaces: splitCsv(str("namespaces")),
		commitShas: splitCsv(str("commit_shas")),
		attributeFilters: buildAttributeFiltersFromParams(params, "attribute_filter"),
		resourceAttributeFilters: buildAttributeFiltersFromParams(params, "resource_filter"),
		numericAggregation: numericAggregationParam(params),
	}
}

function pipeParamsToTracesBreakdownOpts(
	params: PipeParams,
	limitParam: (def: number) => number,
	apdexThresholdParam: (def: number) => number,
): TracesBreakdownOpts {
	const str = (key: string) => paramText(params[key])

	let groupBy = "service"
	let groupByAttributeKey: string | undefined
	if (str("group_by_all")) groupBy = "all"
	else if (str("group_by_namespace")) groupBy = "namespace"
	else if (str("group_by_environment")) groupBy = "environment"
	else if (str("group_by_service")) groupBy = "service"
	else if (str("group_by_span_name")) groupBy = "span_name"
	else if (str("group_by_status_code")) groupBy = "status_code"
	else if (str("group_by_http_method")) groupBy = "http_method"
	else if (str("group_by_attribute")) {
		groupBy = "attribute"
		groupByAttributeKey = str("group_by_attribute")
	}

	return {
		metric: "count",
		allMetrics: true,
		groupBy,
		groupByAttributeKey,
		limit: limitParam(10),
		apdexThresholdMs: apdexThresholdParam(500),
		serviceName: str("service_name"),
		spanName: str("span_name"),
		rootOnly: !!str("root_only"),

		errorsOnly: errorsOnlyParam(str("errors_only")),
		environments: splitCsv(str("environments")),
		namespaces: splitCsv(str("namespaces")),
		commitShas: splitCsv(str("commit_shas")),
		attributeFilters: buildAttributeFiltersFromParams(params, "attribute_filter"),
		resourceAttributeFilters: buildAttributeFiltersFromParams(params, "resource_filter"),
		numericAggregation: numericAggregationParam(params),
	}
}
