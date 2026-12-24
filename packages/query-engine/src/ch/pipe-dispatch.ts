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
import {
	Number as Num,
	Array as A,
	Clock,
	type DateTime,
	Effect,
	Match,
	Option,
	Result,
	Schema,
	String as Str,
} from "effect"
import type * as CH from "@maple-dev/effect-orm/expr"
import { formatWarehouseDateTime, parseUtc, parseWarehouseDateTime } from "../datetime"
import { exactDateTime64 } from "./tables"
import {
	attributeIndexMode,
	logEnvironmentSource,
	traceEnvironmentSource,
	traceReadModes,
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
import {
	errorRateByServiceQuery,
	logsCountQuery,
	logsFacetsQuery,
	logsListQuery,
	type LogsListOpts,
} from "./queries/logs"
import { listMetricsQuery, metricsSummaryQuery } from "./queries/metrics"
import { serviceDependenciesInvolvingServiceQuery, serviceDependenciesSQL } from "./queries/service-map"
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
	MAX_ANY_SPAN_FILTERS,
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
	Option.getOrUndefined(
		Option.map(Option.fromUndefinedOr(value), (value) => A.filter(Str.split(",")(value), Str.isNonEmpty)),
	)

const isEnvironmentList = Schema.is(Schema.Array(Schema.String))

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

const DEFAULT_PIPE_WINDOW_MS = Num.multiply(Num.multiply(Num.multiply(24, 60), 60), 1000)
const MAX_START_ONLY_PIPE_WINDOW_MS = Num.multiply(
	Num.multiply(Num.multiply(Num.multiply(90, 24), 60), 60),
	1000,
)
const START_ONLY_CLOCK_SKEW_MS = Num.multiply(60, 1000)
const MAX_PIPE_LIMIT = 10_000
const MAX_PIPE_OFFSET = 100_000
const MAX_PIPE_BUCKET_SECONDS = Num.multiply(86_400, 30)
const MAX_PIPE_APDEX_MS = 3_600_000

const decodeAttributeFilters = Schema.decodeUnknownOption(Schema.Array(AttributeFilter))

function parseMetricType(value: string | undefined): MetricType | undefined {
	return value != null && METRIC_TYPES.has(value) ? (value as MetricType) : undefined
}

interface PipeTimeWindow {
	readonly startTime: string
	readonly endTime: string
}

const invalidPipeTimestamp = (
	pipe: string,
	name: "start_time" | "end_time",
	raw: string,
): Effect.Effect<never, QueryBuilderError> =>
	Effect.fail(
		new QueryBuilderError({
			code: "InvalidLiteral",
			message: `pipe \`${pipe}\` param \`${name}\` (\`${raw}\`) is not a valid timestamp`,
		}),
	)

const resolvePipeTimeWindow = (
	pipe: string,
	rawStartTime: string | undefined,
	rawEndTime: string | undefined,
): Effect.Effect<PipeTimeWindow, QueryBuilderError> => {
	if (rawStartTime !== undefined && rawEndTime !== undefined) {
		if (Number.isNaN(parseWarehouseDateTime(rawStartTime))) {
			return invalidPipeTimestamp(pipe, "start_time", rawStartTime)
		}
		if (Number.isNaN(parseWarehouseDateTime(rawEndTime))) {
			return invalidPipeTimestamp(pipe, "end_time", rawEndTime)
		}
		return Effect.succeed({ startTime: rawStartTime, endTime: rawEndTime })
	}
	if (rawEndTime !== undefined) {
		const parsedEnd = parseWarehouseDateTime(rawEndTime)
		if (Number.isNaN(parsedEnd)) {
			return invalidPipeTimestamp(pipe, "end_time", rawEndTime)
		}
		return Effect.succeed({
			startTime: formatWarehouseDateTime(Num.subtract(parsedEnd, DEFAULT_PIPE_WINDOW_MS)),
			endTime: formatWarehouseDateTime(parsedEnd),
		})
	}
	return Effect.gen(function* () {
		const nowMs = yield* Clock.currentTimeMillis
		if (rawStartTime !== undefined) {
			const parsedStart = parseWarehouseDateTime(rawStartTime)
			if (Number.isNaN(parsedStart)) {
				return yield* invalidPipeTimestamp(pipe, "start_time", rawStartTime)
			}
			if (parsedStart > Num.sum(nowMs, START_ONLY_CLOCK_SKEW_MS)) {
				return yield* new QueryBuilderError({
					code: "InvalidLiteral",
					message: `pipe \`${pipe}\` param \`start_time\` without \`end_time\` cannot be in the future; pass an explicit \`end_time\``,
				})
			}
			if (Num.subtract(nowMs, parsedStart) > MAX_START_ONLY_PIPE_WINDOW_MS) {
				return yield* new QueryBuilderError({
					code: "InvalidLiteral",
					message: `pipe \`${pipe}\` param \`start_time\` without \`end_time\` exceeds the maximum 90-day window; pass an explicit \`end_time\``,
				})
			}
			return {
				startTime: rawStartTime,
				endTime: formatWarehouseDateTime(Num.ReducerMax.combine(nowMs, parsedStart)),
			}
		}
		return {
			startTime: formatWarehouseDateTime(Num.subtract(nowMs, DEFAULT_PIPE_WINDOW_MS)),
			endTime: formatWarehouseDateTime(nowMs),
		}
	})
}

/**
 * Lower a named pipe + wire params to SQL.
 * Returns undefined for unknown pipes (caller should handle gracefully).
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
	// One namespace as written (a comma in it is not a separator), else the `namespaces` list.
	const namespacesParam = (): Array<string> | undefined => {
		const exact = str("service_namespace")
		return exact === undefined ? splitCsv(str("namespaces")) : [exact]
	}
	const rawStartTime = str("start_time")
	const rawEndTime = str("end_time")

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
		opts: {
			readonly min: number
			readonly max?: number
			readonly rejectAboveMax?: boolean
			readonly allowFloat?: boolean
		},
	): Effect.Effect<number | undefined, QueryBuilderError>
	function validatedInt(
		key: string,
		opts: {
			readonly min: number
			readonly max?: number
			readonly rejectAboveMax?: boolean
			readonly allowFloat?: boolean
		},
		def: number,
	): Effect.Effect<number, QueryBuilderError>
	function validatedInt(
		key: string,
		opts: {
			readonly min: number
			readonly max?: number
			readonly rejectAboveMax?: boolean
			readonly allowFloat?: boolean
		},
		def?: number,
	): Effect.Effect<number | undefined, QueryBuilderError> {
		const parsed = parseParamNumber(key)
		if (parsed === undefined) return def === undefined ? Effect.undefined : Effect.succeed(def)
		if (
			!Number.isFinite(parsed) ||
			(!opts.allowFloat && !Number.isInteger(parsed)) ||
			parsed < opts.min
		) {
			return Effect.fail(
				new QueryBuilderError({
					code: "InvalidLiteral",
					message: `pipe \`${pipe}\` param \`${key}\` must be ${opts.allowFloat ? "a finite number" : "an integer"} >= ${opts.min}`,
				}),
			)
		}
		if (opts.max !== undefined && parsed > opts.max) {
			if (opts.rejectAboveMax) {
				return Effect.fail(
					new QueryBuilderError({
						code: "InvalidLiteral",
						message: `pipe \`${pipe}\` param \`${key}\` must be <= ${opts.max}`,
					}),
				)
			}
			return Effect.succeed(opts.max)
		}
		return Effect.succeed(parsed)
	}

	const limitParam = (def: number) => validatedInt("limit", { min: 1, max: MAX_PIPE_LIMIT }, def)
	const offsetParam = (def: number) =>
		validatedInt("offset", { min: 0, max: MAX_PIPE_OFFSET, rejectAboveMax: true }, def)
	const bucketSecondsParam = (def: number) =>
		validatedInt("bucket_seconds", { min: 1, max: MAX_PIPE_BUCKET_SECONDS }, def)
	const minDurationParam = () => validatedInt("min_duration_ms", { min: 0, allowFloat: true })
	const maxDurationParam = () => validatedInt("max_duration_ms", { min: 0, allowFloat: true })
	const minSeverityParam = () => validatedInt("min_severity", { min: 0, max: 24 })
	const apdexThresholdParam = (def: number) =>
		validatedInt("apdex_threshold_ms", { min: 1, max: MAX_PIPE_APDEX_MS, allowFloat: true }, def)

	const attributeFilterArrayParam = (
		key:
			| "attribute_filters"
			| "resource_attribute_filters"
			| "any_span_attribute_filters"
			| "any_span_resource_filters",
	): Effect.Effect<ReadonlyArray<AttributeFilter> | undefined, QueryBuilderError> => {
		const raw = params[key]
		if (raw == null) return Effect.undefined
		const decoded = decodeAttributeFilters(raw)
		if (Option.isNone(decoded)) {
			return Effect.fail(
				new QueryBuilderError({
					code: "InvalidLiteral",
					message: `pipe \`${pipe}\` param \`${key}\` must be an array of valid attribute filters`,
				}),
			)
		}
		return Effect.succeed(decoded.value)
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
		return Option.getOrUndefined(Option.map(Option.fromUndefinedOr(value), (value) => [value]))
	}
	// Trace searches also take a list. A comma in an environment name is literal.
	const traceEnvironments = () =>
		isEnvironmentList(params.deployment_env) ? params.deployment_env : strList("deployment_env")

	/** The filters every log pipe takes: one set, so a page and its count read the same rows. */
	const logFilterOpts = (): Effect.Effect<LogsListOpts, QueryBuilderError> =>
		Effect.gen(function* () {
			const minSeverity = yield* minSeverityParam()
			const attributeFilters = yield* attributeFilterArrayParam("attribute_filters")
			const resourceAttributeFilters = yield* attributeFilterArrayParam("resource_attribute_filters")
			return {
				attributeIndexMode: attributeIndexMode(capabilities, "logs"),
				environmentSource: logEnvironmentSource(capabilities),
				bodySearchMode: logBodySearchMode(capabilities),
				serviceName: str("service"),
				severity: str("severity"),
				minSeverity,
				traceId: str("trace_id"),
				spanId: str("span_id"),
				search: str("search"),
				environments: strList("deployment_env"),
				matchModes:
					str("deployment_env_match_mode") === "contains"
						? { deploymentEnv: "contains" }
						: undefined,
				attributeFilters,
				resourceAttributeFilters,
			}
		})

	/** An `equals` attribute filter, present only when its key param is. */
	const equalsFilter = (keyParam: string, valueParam: string) => {
		const key = str(keyParam)
		return Option.getOrUndefined(
			Option.map(Option.fromUndefinedOr(key), (key) => [
				{ key, value: str(valueParam), mode: "equals" as const },
			]),
		)
	}

	/** A single attribute filter that honours `exists` when its flag param is set. */
	const singleAttributeFilter = (keyParam: string, valueParam: string, existsParam: string) => {
		const key = str(keyParam)
		if (key === undefined) return undefined
		if (bool(existsParam)) return [{ key, mode: "exists" as const }]
		return [{ key, value: str(valueParam), mode: "equals" as const }]
	}

	/** The single-filter params and the array param of one map, as one list. */
	const both = (
		single: ReadonlyArray<AttributeFilter> | undefined,
		passed: ReadonlyArray<AttributeFilter> | undefined,
	): ReadonlyArray<AttributeFilter> | undefined =>
		single === undefined && passed === undefined ? undefined : [...(single ?? []), ...(passed ?? [])]

	// `http_method` is an equality filter on the `http.method` span attribute.
	const withHttpMethod = (filters: ReadonlyArray<AttributeFilter> | undefined) => {
		const httpMethod = str("http_method")
		return httpMethod === undefined
			? filters
			: [...(filters ?? []), { key: "http.method", value: httpMethod, mode: "equals" as const }]
	}

	// Split across four groups because Pipeable.pipe's typed overloads stop at 20 transformations.
	const matchCore = Match.value(pipe).pipe(
		Match.when(
			"list_traces",
			() =>
				({ startTime, endTime }: PipeTimeWindow) =>
					Effect.gen(function* () {
						const limit = yield* limitParam(100)
						const offset = yield* offsetParam(0)
						const minDurationMs = yield* minDurationParam()
						const maxDurationMs = yield* maxDurationParam()
						const cursor = yield* pipeCursor(str("cursor"))
						const passedFilters = yield* attributeFilterArrayParam("attribute_filters")
						const passedResourceFilters = yield* attributeFilterArrayParam(
							"resource_attribute_filters",
						)
						const anySpan = yield* attributeFilterArrayParam("any_span_attribute_filters")
						const anyResource = yield* attributeFilterArrayParam("any_span_resource_filters")
						const anySpanFilters = [
							...A.map(anySpan ?? [], (filter) => ({ scope: "span" as const, filter })),
							...A.map(anyResource ?? [], (filter) => ({ scope: "resource" as const, filter })),
						]
						// Each one is a pass over the window's spans, and an OR group has no single trace set.
						if (
							anySpanFilters.length > MAX_ANY_SPAN_FILTERS ||
							A.some(anySpanFilters, (entry) => entry.filter.or !== undefined)
						) {
							return yield* new QueryBuilderError({
								code: "InvalidLiteral",
								message: `pipe \`${pipe}\` takes at most ${MAX_ANY_SPAN_FILTERS} any-span filters, without OR groups`,
							})
						}
						return yield* compile(
							tracesRootListQuery({
								...traceReadModes(capabilities),
								limit,
								offset,
								cursor,
								serviceName: str("service"),
								spanName: str("span_name"),
								errorsOnly: spanListHasError,
								minDurationMs,
								maxDurationMs,
								environments: traceEnvironments(),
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
									both(
										singleAttributeFilter(
											"attribute_filter_key",
											"attribute_filter_value",
											"attribute_filter_exists",
										),
										passedFilters,
									),
								),
								resourceAttributeFilters: both(
									equalsFilter("resource_filter_key", "resource_filter_value"),
									passedResourceFilters,
								),
								anySpanFilters,
							}),
							{ orgId, startTime, endTime },
						)
					}),
		),
		Match.when(
			"span_hierarchy",
			() =>
				({ startTime, endTime }: PipeTimeWindow) =>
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
		Match.when(
			"traces_duration_stats",
			() =>
				({ startTime, endTime }: PipeTimeWindow) =>
					Effect.gen(function* () {
						const minDurationMs = yield* minDurationParam()
						const maxDurationMs = yield* maxDurationParam()
						return yield* compile(
							tracesDurationStatsQuery({
								// The pipe surface has no missing-table retry, so it keeps the raw read.
								rawOnly: true,
								serviceName: str("service"),
								spanName: str("span_name"),
								hasError,
								minDurationMs,
								maxDurationMs,
								httpMethod: str("http_method"),
								httpStatusCode: str("http_status_code"),
								deploymentEnv: str("deployment_env"),
								rootSpanKind: str("span_kind"),
								rootStatusCode: str("status_code"),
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
							}),
							{ orgId, startTime, endTime },
						)
					}),
		),
		Match.when(
			"traces_facets",
			() =>
				({ startTime, endTime }: PipeTimeWindow) =>
					Effect.gen(function* () {
						const minDurationMs = yield* minDurationParam()
						const maxDurationMs = yield* maxDurationParam()
						return yield* compileUnion(
							tracesFacetsQuery({
								// The pipe surface has no missing-table retry, so it keeps the raw read.
								rawOnly: true,
								...traceReadModes(capabilities),
								serviceName: str("service"),
								spanName: str("span_name"),
								hasError,
								minDurationMs,
								maxDurationMs,
								httpMethod: str("http_method"),
								httpStatusCode: str("http_status_code"),
								deploymentEnv: str("deployment_env"),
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
						)
					}),
		),
		Match.when(
			"list_logs",
			() =>
				({ startTime, endTime }: PipeTimeWindow) =>
					Effect.gen(function* () {
						const filters = yield* logFilterOpts()
						const limit = yield* limitParam(50)
						const offset = yield* offsetParam(0)
						return yield* compile(
							logsListQuery({
								...filters,
								cursor: str("cursor"),
								limit,
								offset,
								order: str("order") === "asc" ? "asc" : undefined,
							}),
							{ orgId, startTime, endTime },
						)
					}),
		),
		Match.when(
			"list_log_pattern_samples",
			() =>
				({ startTime, endTime }: PipeTimeWindow) =>
					Effect.gen(function* () {
						const filters = yield* logFilterOpts()
						const limit = yield* limitParam(5000)
						const offset = yield* offsetParam(0)
						return yield* compile(
							logsListQuery({
								...filters,
								projection: "patternSample",
								cursor: str("cursor"),
								limit,
								offset,
								order: str("order") === "asc" ? "asc" : undefined,
							}),
							{ orgId, startTime, endTime },
						)
					}),
		),
		Match.when(
			"logs_count",
			() =>
				({ startTime, endTime }: PipeTimeWindow) =>
					Effect.gen(function* () {
						const filters = yield* logFilterOpts()
						return yield* compile(logsCountQuery(filters), { orgId, startTime, endTime })
					}),
		),
		Match.when(
			"logs_facets",
			() =>
				({ startTime, endTime }: PipeTimeWindow) =>
					eraseType(
						compileUnion(
							logsFacetsQuery({
								environmentSource: logEnvironmentSource(capabilities),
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
		Match.when(
			"error_rate_by_service",
			() =>
				({ startTime, endTime }: PipeTimeWindow) =>
					eraseType(compile(errorRateByServiceQuery(), { orgId, startTime, endTime })),
		),
	)
	const matchServices = matchCore.pipe(
		Match.when(
			"service_overview",
			() =>
				({ startTime, endTime }: PipeTimeWindow) =>
					eraseType(
						compile(
							serviceOverviewQuery({
								serviceName: str("service_name"),
								environments: splitCsv(str("environments")),
								namespaces: namespacesParam(),
								commitShas: splitCsv(str("commit_shas")),
							}),
							{ orgId, startTime, endTime },
						),
					),
		),
		Match.when(
			"service_overview_compare",
			() =>
				({ startTime, endTime }: PipeTimeWindow) =>
					eraseType(
						compilePeriodCompare(
							serviceOverviewQuery({
								serviceName: str("service_name"),
								environments: splitCsv(str("environments")),
								namespaces: namespacesParam(),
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
		Match.when(
			"services_facets",
			() =>
				({ startTime, endTime }: PipeTimeWindow) =>
					eraseType(compile(servicesFacetsQuery(), { orgId, startTime, endTime })),
		),
		Match.when(
			"service_releases_timeline",
			() =>
				({ startTime, endTime }: PipeTimeWindow) =>
					withParam("service_name", (serviceName) =>
						Effect.gen(function* () {
							const bucketSeconds = yield* bucketSecondsParam(300)
							return yield* compile(
								serviceReleasesTimelineQuery({
									serviceName,
									bucketSeconds,
								}),
								{ orgId, startTime, endTime, bucketSeconds },
							)
						}),
					),
		),
		Match.when(
			"service_apdex_time_series",
			() =>
				({ startTime, endTime }: PipeTimeWindow) =>
					withParam("service_name", (serviceName) =>
						Effect.gen(function* () {
							const bucketSeconds = yield* bucketSecondsParam(60)
							const apdexThresholdMs = yield* apdexThresholdParam(500)
							return yield* compile(
								serviceApdexTimeseriesQuery({
									serviceName,
									environments: strList("deployment_env"),
									apdexThresholdMs,
									bucketSeconds,
								}),
								{ orgId, startTime, endTime, bucketSeconds },
							)
						}),
					),
		),
		Match.when(
			"get_service_usage",
			() =>
				({ startTime, endTime }: PipeTimeWindow) =>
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
		Match.when(
			"get_service_usage_compare",
			() =>
				({ startTime, endTime }: PipeTimeWindow) =>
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
		Match.when("service_dependencies", () => ({ startTime, endTime }: PipeTimeWindow) => {
			const deploymentEnv = str("deployment_env")
			const serviceName = str("service_name")
			const window = { orgId, startTime, endTime }
			// The row limit has to count one service's edges: a quiet service's are not in the org's top.
			return serviceName === undefined
				? eraseType(serviceDependenciesSQL({ deploymentEnv }, window))
				: eraseType(
						compile(
							serviceDependenciesInvolvingServiceQuery({ serviceName, deploymentEnv }),
							window,
						),
					)
		}),
	)
	const matchErrorsAndMetrics = matchServices.pipe(
		Match.when(
			"errors_by_type",
			() =>
				({ startTime, endTime }: PipeTimeWindow) =>
					Effect.gen(function* () {
						const limit = yield* limitParam(50)
						return yield* compile(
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
								limit,
							}),
							{ orgId, startTime, endTime },
						)
					}),
		),
		Match.when(
			"errors_timeseries",
			() =>
				({ startTime, endTime }: PipeTimeWindow) =>
					withParam("fingerprint_hash", (fingerprintHash) =>
						Effect.gen(function* () {
							const bucketSeconds = yield* bucketSecondsParam(3600)
							return yield* compile(
								errorsTimeseriesQuery({
									fingerprintHash,
									services: splitCsv(str("services")),
								}),
								{ orgId, startTime, endTime, bucketSeconds },
							)
						}),
					),
		),
		Match.when(
			"errors_facets",
			() =>
				({ startTime, endTime }: PipeTimeWindow) =>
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
		Match.when(
			"errors_summary",
			() =>
				({ startTime, endTime }: PipeTimeWindow) =>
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
		Match.when(
			"error_detail_traces",
			() =>
				({ startTime, endTime }: PipeTimeWindow) =>
					withParam("fingerprint_hash", (fingerprintHash) =>
						Effect.gen(function* () {
							const limit = yield* limitParam(10)
							return yield* compile(
								errorDetailTracesQuery({
									fingerprintHash,
									rootOnly: bool("root_only"),
									services: splitCsv(str("services")),
									limit,
								}),
								{ orgId, startTime, endTime },
							)
						}),
					),
		),
		Match.when(
			"error_issues",
			() =>
				({ startTime, endTime }: PipeTimeWindow) =>
					Effect.gen(function* () {
						const limit = yield* limitParam(50)
						return yield* compile(
							errorIssuesQuery({
								services: splitCsv(str("services")),
								deploymentEnvs: splitCsv(str("deployment_envs")),
								fingerprintHashes: splitCsv(str("fingerprint_hashes")),
								exceptionTypes: splitCsv(str("exception_types")),
								limit,
							}),
							{ orgId, startTime, endTime },
						)
					}),
		),
		Match.when(
			"error_issue_timeseries",
			() =>
				({ startTime, endTime }: PipeTimeWindow) =>
					withParam("fingerprint_hash", (fingerprintHash) =>
						Effect.gen(function* () {
							const bucketSeconds = yield* bucketSecondsParam(3600)
							return yield* compile(
								errorIssueTimeseriesQuery({ fingerprintHashes: [fingerprintHash] }),
								{
									orgId,
									startTime,
									endTime,
									bucketSeconds,
								},
							)
						}),
					),
		),
		Match.when(
			"error_issue_sample_traces",
			() =>
				({ startTime, endTime }: PipeTimeWindow) =>
					withParam("fingerprint_hash", (fingerprintHash) =>
						Effect.gen(function* () {
							const limit = yield* limitParam(25)
							return yield* compile(
								// No `UserId`: the pipe has no fallback for a cluster without migration 0057.
								errorIssueSampleTracesQuery({
									fingerprintHashes: [fingerprintHash],
									limit,
									withUserId: false,
								}),
								{
									orgId,
									startTime,
									endTime,
								},
							)
						}),
					),
		),
		Match.when(
			"error_issue_environments",
			() =>
				({ startTime, endTime }: PipeTimeWindow) =>
					withParam("fingerprint_hash", (fingerprintHash) =>
						Effect.gen(function* () {
							const limit = yield* limitParam(20)
							return yield* compile(
								errorIssueEnvironmentsQuery({
									fingerprintHashes: [fingerprintHash],
									limit,
								}),
								{
									orgId,
									startTime,
									endTime,
								},
							)
						}),
					),
		),
		Match.when(
			"list_metrics",
			() =>
				({ startTime, endTime }: PipeTimeWindow) =>
					Effect.gen(function* () {
						const limit = yield* limitParam(100)
						const offset = yield* offsetParam(0)
						return yield* compile(
							listMetricsQuery({
								serviceName: str("service"),
								metricType: str("metric_type"),
								search: str("search"),
								limit,
								offset,
							}),
							{ orgId, startTime, endTime },
						)
					}),
		),
		Match.when(
			"metrics_summary",
			() =>
				({ startTime, endTime }: PipeTimeWindow) =>
					eraseType(
						compile(metricsSummaryQuery({ serviceName: str("service") }), {
							orgId,
							startTime,
							endTime,
						}),
					),
		),
	)
	const build = matchErrorsAndMetrics.pipe(
		Match.when(
			"span_attribute_keys",
			() =>
				({ startTime, endTime }: PipeTimeWindow) =>
					Effect.gen(function* () {
						const limit = yield* limitParam(200)
						// The hourly rollup has no ServiceName; a service filter reads raw spans.
						const serviceName = str("service_name")
						if (serviceName) {
							return yield* compile(serviceScopedAttributeKeysQuery({ scope: "span", limit }), {
								orgId,
								startTime,
								endTime,
								serviceName,
							})
						}
						return yield* compile(attributeKeysQuery({ scope: "span", limit }), {
							orgId,
							startTime,
							endTime,
						})
					}),
		),
		Match.when(
			"resource_attribute_keys",
			() =>
				({ startTime, endTime }: PipeTimeWindow) =>
					Effect.gen(function* () {
						const limit = yield* limitParam(200)
						// The hourly rollup has no ServiceName; a service filter reads raw spans.
						const serviceName = str("service_name")
						if (serviceName) {
							return yield* compile(
								serviceScopedAttributeKeysQuery({ scope: "resource", limit }),
								{
									orgId,
									startTime,
									endTime,
									serviceName,
								},
							)
						}
						return yield* compile(attributeKeysQuery({ scope: "resource", limit }), {
							orgId,
							startTime,
							endTime,
						})
					}),
		),
		Match.when(
			"metric_attribute_keys",
			() =>
				({ startTime, endTime }: PipeTimeWindow) =>
					Effect.gen(function* () {
						const limit = yield* limitParam(200)
						// Optional per-metric scoping: reads the raw metric table (the hourly
						// rollup carries no MetricName column).
						const metricName = str("metric_name")
						const metricType = parseMetricType(str("metric_type"))
						if (metricName && metricType) {
							return yield* compile(
								metricScopedAttributeKeysQuery({
									metricType,
									serviceName: str("service_name"),
									limit,
								}),
								{ orgId, startTime, endTime, metricName },
							)
						}
						return yield* compile(attributeKeysQuery({ scope: "metric", limit }), {
							orgId,
							startTime,
							endTime,
						})
					}),
		),
		Match.when(
			"span_attribute_values",
			() =>
				({ startTime, endTime }: PipeTimeWindow) =>
					withParam("attribute_key", (attributeKey) =>
						Effect.gen(function* () {
							const limit = yield* limitParam(50)
							const serviceName = str("service_name")
							if (serviceName) {
								return yield* compile(
									serviceScopedAttributeValuesQuery({
										scope: "span",
										attributeKey,
										limit,
									}),
									{ orgId, startTime, endTime, serviceName },
								)
							}
							return yield* compile(
								spanAttributeValuesQuery({
									attributeKey,
									limit,
								}),
								{ orgId, startTime, endTime },
							)
						}),
					),
		),
		Match.when(
			"resource_attribute_values",
			() =>
				({ startTime, endTime }: PipeTimeWindow) =>
					withParam("attribute_key", (attributeKey) =>
						Effect.gen(function* () {
							const limit = yield* limitParam(50)
							const serviceName = str("service_name")
							if (serviceName) {
								return yield* compile(
									serviceScopedAttributeValuesQuery({
										scope: "resource",
										attributeKey,
										limit,
									}),
									{ orgId, startTime, endTime, serviceName },
								)
							}
							return yield* compile(
								resourceAttributeValuesQuery({
									attributeKey,
									limit,
								}),
								{ orgId, startTime, endTime },
							)
						}),
					),
		),
		Match.when(
			"metric_attribute_values",
			() =>
				({ startTime, endTime }: PipeTimeWindow) =>
					withParam("attribute_key", (attributeKey) =>
						Effect.gen(function* () {
							const limit = yield* limitParam(50)
							const metricName = str("metric_name")
							const metricType = parseMetricType(str("metric_type"))
							if (metricName && metricType) {
								return yield* compile(
									metricScopedAttributeValuesQuery({
										metricType,
										serviceName: str("service_name"),
										attributeKey,
										limit,
									}),
									{ orgId, startTime, endTime, metricName },
								)
							}
							return yield* compile(
								metricAttributeValuesQuery({
									attributeKey,
									limit,
								}),
								{ orgId, startTime, endTime },
							)
						}),
					),
		),
		Match.when(
			"custom_traces_timeseries",
			() =>
				({ startTime, endTime }: PipeTimeWindow) =>
					Effect.gen(function* () {
						const apdexThresholdMs = yield* apdexThresholdParam(500)
						const bucketSeconds = yield* bucketSecondsParam(60)
						const tsOpts: TracesTimeseriesOpts = {
							...pipeParamsToTracesTimeseriesOpts(params, apdexThresholdMs),
							bucketSeconds,
							overviewTiers: hasWarehouseTable(
								capabilities,
								Datasources.serviceOverviewMinutely,
							)
								? undefined
								: "hour",
							...traceReadModes(capabilities),
						}
						return yield* compile(tracesTimeseriesQuery(tsOpts), {
							orgId,
							startTime,
							endTime,
							bucketSeconds,
						})
					}),
		),
		Match.when(
			"custom_traces_breakdown",
			() =>
				({ startTime, endTime }: PipeTimeWindow) =>
					Effect.gen(function* () {
						const limit = yield* limitParam(10)
						const apdexThresholdMs = yield* apdexThresholdParam(500)
						const bdOpts = {
							...pipeParamsToTracesBreakdownOpts(params, limit, apdexThresholdMs),
							...traceReadModes(capabilities),
						}
						return yield* compile(tracesBreakdownQuery(bdOpts), { orgId, startTime, endTime })
					}),
		),
		Match.when(
			"top_operations",
			() =>
				({ startTime, endTime }: PipeTimeWindow) =>
					Effect.gen(function* () {
						const metric = (str("metric") ?? "count") as TracesMetric
						const serviceName = str("service_name") ?? ""
						const limit = yield* limitParam(20)
						const environment = str("deployment_env") ?? str("environment")
						// The rollups answer every metric but apdex; a cluster without them reads raw spans,
						// as does an empty service name, which the raw edge branch would not filter on.
						return yield* isRollupTopOperationsMetric(metric) &&
						serviceName !== "" &&
						str("raw_only") !== "1" &&
						hasWarehouseTable(capabilities, Datasources.serviceOperationsMinutely) &&
						hasWarehouseTable(capabilities, Datasources.serviceOperationsHourly)
							? compile(topOperationsRollupQuery({ metric, serviceName, limit, environment }), {
									orgId,
									startTime,
									endTime,
								})
							: compile(
									topOperationsQuery({
										metric,
										limit,
										environment,
										environmentSource: traceEnvironmentSource(capabilities),
									}),
									{ orgId, startTime, endTime, serviceName },
								)
					}),
		),
		Match.when(
			"slow_traces",
			() =>
				({ startTime, endTime }: PipeTimeWindow) =>
					Effect.gen(function* () {
						const limit = yield* limitParam(10)
						return yield* compile(
							slowTracesQuery({
								service: str("service"),
								environment: str("deployment_env") ?? str("environment"),
								spanKind: str("span_kind"),
								statusCode: str("status_code"),
								limit,
							}),
							{ orgId, startTime, endTime },
						)
					}),
		),
		Match.when(
			"span_search",
			() =>
				({ startTime, endTime }: PipeTimeWindow) =>
					Effect.gen(function* () {
						const httpMethod = str("http_method")
						const passedFilters = yield* attributeFilterArrayParam("attribute_filters")
						const resourceAttributeFilters = yield* attributeFilterArrayParam(
							"resource_attribute_filters",
						)
						const minDurationMs = yield* minDurationParam()
						const maxDurationMs = yield* maxDurationParam()
						const limit = yield* limitParam(20)
						const offset = yield* offsetParam(0)
						// `--http-method` is just an equality filter on the `http.method`
						// span attribute, so fold it into the attribute-filter list.
						const attributeFilters: ReadonlyArray<AttributeFilter> | undefined = httpMethod
							? [
									...(passedFilters ?? []),
									{ key: "http.method", value: httpMethod, mode: "equals" },
								]
							: passedFilters
						return yield* compile(
							spanSearchQuery({
								serviceName: str("service"),
								spanName: str("span_name"),
								matchModes:
									str("span_name_match_mode") === "contains"
										? { spanName: "contains" }
										: undefined,
								errorsOnly: spanListHasError,
								minDurationMs,
								maxDurationMs,
								environments: traceEnvironments(),
								attributeFilters,
								resourceAttributeFilters,
								traceId: str("trace_id"),
								limit,
								offset,
							}),
							{ orgId, startTime, endTime },
						)
					}),
		),
		Match.orElse(() => undefined),
	)

	if (build === undefined) return undefined
	return Effect.flatMap(resolvePipeTimeWindow(pipe, rawStartTime, rawEndTime), build)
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
	apdexThresholdMs: number,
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
		apdexThresholdMs,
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
	limit: number,
	apdexThresholdMs: number,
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
		limit,
		apdexThresholdMs,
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
