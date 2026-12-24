// The shared operation surface the CLI commands call.
//
// This is also where local and remote diverge. Local mode runs the
// @maple/query-engine observability helpers through `WarehouseExecutor`;
// remote mode calls Maple's public v2 API (see `remote-ops.ts`). The branch
// lives here, at the operation level, rather than behind a shared executor:
// v2 is a resource API with no generic `query(pipeName, params)` to implement,
// so there is nothing for an executor-shaped seam to stand in for.
//
// Every operation returns the same type in both modes, so commands and
// renderers never learn which backend answered. Optional inputs are CLI flags: undefined is an unset flag.

import {
	Number as Num,
	Clock,
	DateTime,
	Effect,
	Option,
	References,
	Schema,
	Array as Arr,
	String as Str,
} from "effect"
import { CH, computeBucketSecondsForRange } from "@maple/query-engine"
import { type TracesMetric } from "@maple/domain/query-engine"
import { MAX_RETENTION_DAYS } from "@maple/domain/retention"
import { prepareRawSql } from "@maple/query-engine/runtime/raw-sql"
import {
	type SqlQueryOptions,
	WarehouseExecutor,
	listServices as obsListServices,
	searchTraces as obsSearchTraces,
	inspectTrace as obsInspectTrace,
	spanDetail as obsSpanDetail,
	INGEST_FRESHNESS_MAX_HOURS,
	ingestFreshness as obsIngestFreshness,
	findErrors as obsFindErrors,
	errorDetail as obsErrorDetail,
	diagnoseService as obsDiagnoseService,
	searchLogs as obsSearchLogs,
	mineLogPatterns as obsMineLogPatterns,
	compareLogPatterns as obsCompareLogPatterns,
	exploreAttributeKeys as obsAttributeKeys,
	exploreAttributeValues as obsAttributeValues,
	serviceMap as obsServiceMap,
	findSlowTraces as obsFindSlowTraces,
	topOperations as obsTopOperations,
	metricExemplars as obsMetricExemplars,
	spanFidelity,
	type MineLogPatternsOutput,
	type SearchLogsOutput,
	type SearchTracesOutput,
	type ServiceEdge,
	type SpanDetailResult,
} from "@maple/query-engine/observability"
import { detectPlatform } from "@maple/domain/cloud-platform"
import {
	describeWarehouseTable,
	listWarehouseTables,
	suggestWarehouseTables,
} from "@maple/domain/tinybird/warehouse-catalog"
import { MetricType, rawSqlIssue } from "@maple/domain"
import { WarehouseInvalidSqlError } from "@maple/domain/http/warehouse-errors"
import type { WarehouseQueryName } from "@maple/domain/warehouse-queries"
import type { ListMetricsRow as ListMetricsOutput } from "@maple/query-engine/ch"
import { executeLocalQuery } from "@maple/query-engine/local"
import {
	fingerprintSql,
	mapWarehouseError,
	SQL_TRACE_MAX,
	truncateSql,
	warehouseFailureAttributes,
	warehouseHttpClient,
} from "@maple/query-engine/execution"
import { HttpClient } from "effect/http"
import { verboseLogging } from "../lib/debug"
import {
	CliNotFoundError,
	CliUsageError,
	LocalServerAccessDeniedError,
	LocalServerUnreachableError,
	ReadOnlyQueryError,
} from "../lib/errors"
import {
	isLocalUnreachable,
	isNotMapleServer,
	type LocalAccessDenial,
	localAccessDenial,
	readOnlyRejection,
} from "../lib/failure"
import type {
	CompareRow,
	ErrorRow,
	MetricSeriesOutput,
	ServiceMapResult,
	TopOperationRow,
} from "../lib/views"
import { LOCAL_ORG_ID, localDriverError } from "./executor"
import { Mode, type ModeError } from "./mode"
import * as Remote from "./remote-ops"
import * as RemoteMcp from "./remote-mcp-ops"
import { type MapleMcpClient, type McpToolOutput, makeMcpClient } from "./mcp-client"
import {
	type MapleV2Client,
	type RemoteError,
	makeV2Client,
	toWarehouseError,
	unsupportedInLocal,
	unsupportedInRemote,
} from "./v2-client"
import { parseTimestampMs, type Range } from "./time"
import type { Expr } from "@maple/promql"
import { type PromqlWindow, toPromqlOutput } from "./promql"
import { localPromqlMetricNames, runLocalPromql } from "./promql-local"

type AttrSource = "traces" | "metrics" | "services"
type AttrScope = "span" | "resource"

/** The workspace's two surfaces: v2 resources first, MCP tools where v2 has no resource. */
interface RemoteClients {
	readonly v2: MapleV2Client
	readonly mcp: MapleMcpClient
}

type Backend =
	| { readonly _tag: "local"; readonly baseUrl: string }
	| ({ readonly _tag: "remote" } & RemoteClients)

/** Resolve the backend once per operation: the local URL, or clients for the workspace. */
const backend: Effect.Effect<Backend, ModeError, Mode | HttpClient.HttpClient> = Effect.gen(function* () {
	const mode = yield* Mode
	const resolved = yield* mode.resolve
	if (resolved._tag === "local") return { _tag: "local", baseUrl: resolved.baseUrl } satisfies Backend
	return {
		_tag: "remote",
		v2: yield* makeV2Client(resolved.apiUrl, resolved.token),
		mcp: yield* makeMcpClient(resolved.apiUrl, resolved.token),
	} satisfies Backend
})

/**
 * The warehouse layer logs every failed query at Error level, SQL included.
 * The CLI prints its own one-line error, so those logs only surface with
 * `--debug` or an explicit `--log-level`.
 */
const quietUnlessVerbose = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
	verboseLogging() ? effect : Effect.provideService(effect, References.MinimumLogLevel, "None")

/** The fix for a refused local query: Maple's access token, or the proxy's credentials. */
const accessDenied = (baseUrl: string, denial: LocalAccessDenial): LocalServerAccessDeniedError => {
	if (denial.by === "maple") {
		return new LocalServerAccessDeniedError({
			url: baseUrl,
			status: denial.status,
			message: `the Maple server at ${baseUrl} requires its access token`,
			hint: "set MAPLE_LOCAL_ACCESS_TOKEN to the token the server was started with",
		})
	}
	const origin = new URL(baseUrl).origin
	return new LocalServerAccessDeniedError({
		url: baseUrl,
		status: denial.status,
		message:
			denial.status < 400
				? `${origin} redirected the request (HTTP ${denial.status}) before it reached Maple`
				: `${origin} refused the request before it reached Maple (HTTP ${denial.status})`,
		hint: `if Cloudflare Access protects it, run \`cloudflared access login ${origin}\`; otherwise set MAPLE_LOCAL_HEADERS to the credentials its proxy expects`,
	})
}

/** A local failure that is really "no Maple server at this URL" or "not let in", named with the URL. */
const localServerFailure =
	(baseUrl: string) =>
	<E>(error: E): E | LocalServerUnreachableError | LocalServerAccessDeniedError => {
		if (isLocalUnreachable(error)) {
			return new LocalServerUnreachableError({
				url: baseUrl,
				message: `could not reach the Maple server at ${baseUrl}`,
				hint: "start it with `maple start`, or set MAPLE_LOCAL_URL to the address it printed",
			})
		}
		const denial = localAccessDenial(error, baseUrl)
		if (denial !== undefined) return accessDenied(baseUrl, denial)
		return isNotMapleServer(error)
			? new LocalServerUnreachableError({
					url: baseUrl,
					message: `${baseUrl} answered, but it is not a Maple server`,
					hint: "set MAPLE_LOCAL_URL to the address `maple start` printed",
				})
			: error
	}

/** How an op fails when it may run over either remote transport: the MCP tool or v2. */
type EitherFailure<Op extends keyof typeof RemoteMcp & keyof typeof Remote> =
	| Effect.Error<ReturnType<(typeof RemoteMcp)[Op]>>
	| Effect.Error<ReturnType<(typeof Remote)[Op]>>

/** Run `remote` against the workspace when one is configured, else `local`. */
const dispatch = <A, E, R, E2, R2>(
	local: Effect.Effect<A, E, R>,
	remote: (clients: RemoteClients) => Effect.Effect<A, E2, R2>,
	pipeName: string,
) =>
	Effect.flatMap(
		backend,
		(
			b,
		): Effect.Effect<
			A,
			E | LocalServerUnreachableError | LocalServerAccessDeniedError | RemoteError,
			R | R2
		> =>
			b._tag === "local"
				? local.pipe(quietUnlessVerbose, Effect.mapError(localServerFailure(b.baseUrl)))
				: Effect.mapError(remote(b), toWarehouseError(pipeName)),
	)

/** The local server's URL when commands run against it, for links into its UI. */
export const localUiBase: Effect.Effect<Option.Option<string>, never, Mode> = Effect.flatMap(
	Mode,
	(mode) => mode.resolve,
).pipe(
	Effect.map((resolved) => (resolved._tag === "local" ? Option.some(resolved.baseUrl) : Option.none())),
	Effect.orElseSucceed(() => Option.none<string>()),
)

/** Pipes whose compiled query filters on the `deployment_env` param. */
const ENV_FILTERED_PIPES: ReadonlySet<string> = new Set([
	"list_traces",
	"list_logs",
	"list_log_pattern_samples",
	"logs_count",
])

/**
 * `searchTraces`, `searchLogs` and `mineLogPatterns` take no environment, but
 * the pipes under them filter on `deployment_env`; this adds it to their calls.
 */
const withEnvironment =
	(environment: Option.Option<string>) =>
	<A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R | WarehouseExecutor> =>
		Option.match(environment, {
			onNone: () => effect,
			onSome: (deployment_env) =>
				Effect.flatMap(WarehouseExecutor, (executor) =>
					Effect.provideService(effect, WarehouseExecutor, {
						...executor,
						query: <P extends WarehouseQueryName>(
							pipe: P,
							params: Record<string, unknown>,
							options?: SqlQueryOptions,
						) =>
							executor.query(
								pipe,
								ENV_FILTERED_PIPES.has(pipe) ? { ...params, deployment_env } : params,
								options,
							),
					}),
				),
		})

export const listServices = (p: { range: Range; environment: Option.Option<string> }) =>
	dispatch(
		obsListServices({
			timeRange: p.range,
			...Option.match(p.environment, {
				onNone: () => undefined,
				onSome: (environment) => ({ environment }),
			}),
		}),
		({ v2 }) => Remote.listServices(v2, p),
		"service_overview",
	)

export const searchTraces = (p: {
	range: Range
	service: Option.Option<string>
	spanName: Option.Option<string>
	hasError: boolean
	minDurationMs: Option.Option<number>
	maxDurationMs: Option.Option<number>
	httpMethod: Option.Option<string>
	environment: Option.Option<string>
	attributeFilters: ReadonlyArray<{
		readonly key: string
		readonly value: string
		readonly mode?: "equals" | "exists"
	}>
	limit: number
	offset: number
}) =>
	Effect.gen(function* () {
		const attrs = p.attributeFilters
		// Span-level search has no environment filter in either mode.
		if (Option.isSome(p.environment) && Option.isSome(p.spanName)) {
			return yield* new CliUsageError({
				message: "--env cannot be combined with --span-name yet",
				hint: "drop one of them; --env filters root spans, --span-name searches every span",
			})
		}
		if (Option.isSome(p.environment) && attrs.length > 0) {
			return yield* new CliUsageError({
				message: "--env cannot be combined with --attr yet",
				hint: "drop --env when filtering by span attributes with --attr",
			})
		}
		const firstAttr = Arr.head(attrs)
		return yield* dispatch(
			obsSearchTraces({
				timeRange: p.range,
				...Option.match(p.service, {
					onNone: () => undefined,
					onSome: (service) => ({ service }),
				}),
				...Option.match(p.spanName, {
					onNone: () => undefined,
					onSome: (spanName) => ({ spanName }),
				}),
				...(Option.isSome(p.spanName) ? { spanNameMatchMode: "contains" as const } : undefined),
				// Only ever `true`: without --errors there is no status filter at all.
				...(p.hasError ? { hasError: true } : undefined),
				...Option.match(p.minDurationMs, {
					onNone: () => undefined,
					onSome: (minDurationMs) => ({ minDurationMs }),
				}),
				...Option.match(p.maxDurationMs, {
					onNone: () => undefined,
					onSome: (maxDurationMs) => ({ maxDurationMs }),
				}),
				...Option.match(p.httpMethod, {
					onNone: () => undefined,
					onSome: (httpMethod) => ({ httpMethod }),
				}),
				...(attrs.length === 0 ? undefined : { attributeFilters: attrs }),
				limit: p.limit,
				offset: p.offset,
			}).pipe(withEnvironment(p.environment)),
			// `/v2/traces/search` matches root spans on an exact name and pages by
			// cursor. The MCP tool searches spans by substring, takes a numeric
			// offset, and accepts an attribute filter, but filters no environment.
			({
				v2,
				mcp,
			}): Effect.Effect<SearchTracesOutput, EitherFailure<"searchTraces"> | CliUsageError> => {
				if (attrs.length > 1) {
					return Effect.fail(
						new CliUsageError({
							message: "remote mode supports at most one --attr filter",
							hint: "pass a single --attr key=value (combine with --span-name to narrow further)",
						}),
					)
				}
				return Option.isNone(p.environment) &&
					(Option.isSome(p.spanName) || p.offset > 0 || Option.isSome(firstAttr))
					? RemoteMcp.searchTraces(mcp, {
							...p,
							attributeKey: Option.map(firstAttr, (attr) => attr.key),
							// An existence filter, or a bare key, sends no value.
							attributeValue: Option.map(
								Option.filter(
									firstAttr,
									(attr) =>
										attr.mode !== "exists" &&
										(attr.mode !== undefined || attr.value !== ""),
								),
								(attr) => attr.value,
							),
						})
					: Remote.searchTraces(v2, p)
			},
			"list_traces",
		)
	})

/**
 * How far back `maple trace <id>` looks for the trace when no window is given: the CLI does
 * not know the org's retention, so the longest any source can keep traces.
 */
export const TRACE_LOOKBACK_DAYS = MAX_RETENTION_DAYS

export const inspectTrace = (p: { traceId: string; range: Option.Option<Range> }) =>
	dispatch(
		obsInspectTrace(p.traceId, {
			includeAttributes: true,
			...Option.match(p.range, {
				onNone: () => ({ widenedLookbackHours: Num.multiply(TRACE_LOOKBACK_DAYS, 24) }),
				onSome: (range) => ({ timeRange: { startTime: range.startTime, endTime: range.endTime } }),
			}),
		}),
		({ v2 }) => Remote.inspectTrace(v2, p),
		"span_hierarchy",
	)

/** One span as `maple span` prints it: the hosted `inspect_span` tool's shape in both modes. */
export type SpanInspectOutput = McpToolOutput<"inspect_span">

/**
 * The local span read in the tool's shape. Fields the read returns beyond the ones named
 * here pass through unchanged, so the output grows with the read.
 */
export const toSpanInspectOutput = (
	result: SpanDetailResult,
	at: Option.Option<string>,
): SpanInspectOutput => {
	const {
		span,
		spanAttributes,
		resourceAttributes,
		widened,
		flags,
		droppedAttributesCount,
		droppedEventsCount,
		droppedLinksCount,
		...rest
	} = result
	const platform = result.found
		? Option.fromUndefinedOr(detectPlatform(spanAttributes, resourceAttributes))
		: Option.none()
	return {
		...rest,
		...span,
		// Unknown is left out, as the hosted tool does: a null count must never read as 0.
		...(result.found
			? spanFidelity({ flags, droppedAttributesCount, droppedEventsCount, droppedLinksCount })
			: undefined),
		...Option.match(platform, { onNone: () => undefined, onSome: (platform) => ({ platform }) }),
		attributes: spanAttributes,
		resourceAttributes,
		...Option.match(at, { onNone: () => undefined, onSome: (timestamp) => ({ timestamp }) }),
		...(widened === true ? { widened: true } : undefined),
	}
}

/**
 * One span's stored detail. `at` is a time near the span (`YYYY-MM-DD HH:mm:ss` UTC): the read
 * then covers the hour around it instead of first locating the trace.
 */
export const inspectSpan = (p: { traceId: string; spanId: string; at: Option.Option<string> }) =>
	dispatch(
		Effect.map(
			obsSpanDetail({
				traceId: p.traceId,
				spanId: p.spanId,
				...Option.match(Option.flatMapNullishOr(p.at, parseTimestampMs), {
					onNone: () => undefined,
					onSome: (ms) => ({ timestampHint: DateTime.toDateUtc(DateTime.makeUnsafe(ms)) }),
				}),
				lookbackHours: Num.multiply(TRACE_LOOKBACK_DAYS, 24),
			}),
			(result) => toSpanInspectOutput(result, p.at),
		),
		// v2's span resource has no platform summary and no AI decode; the tool has both.
		({ mcp }) => RemoteMcp.inspectSpan(mcp, p),
		"span_detail",
	)

/** The table catalog as `maple tables` prints it: the hosted `describe_warehouse_tables` shape. */
export type WarehouseTablesOutput = McpToolOutput<"describe_warehouse_tables">
type DescribedTable = NonNullable<WarehouseTablesOutput["described"]>[number]

/** The hosted tool describes at most this many tables a call; local mode keeps the same cap. */
export const MAX_DESCRIBED_TABLES = 5

const describeLocalTable = (name: string): Effect.Effect<DescribedTable, CliNotFoundError> => {
	const info = describeWarehouseTable(name)
	if (info === null) {
		const suggested = suggestWarehouseTables(name)
		return Effect.fail(
			new CliNotFoundError({
				message: `no table named "${name}"`,
				hint:
					suggested.length > 0
						? `did you mean ${Arr.join(suggested, " or ")}?`
						: "list the tables with `maple tables`",
			}),
		)
	}
	return Effect.succeed({
		name: info.name,
		...Option.match(Option.fromUndefinedOr(info.description), {
			onNone: () => undefined,
			onSome: (description) => ({ description }),
		}),
		columns: [...info.columns],
		...Option.match(Option.fromUndefinedOr(info.sortingKey), {
			onNone: () => undefined,
			onSome: (key) => ({ sortingKey: typeof key === "string" ? [key] : [...key] }),
		}),
		...Option.match(Option.fromUndefinedOr(info.notes), {
			onNone: () => undefined,
			onSome: (notes) => ({ notes: [...notes] }),
		}),
	})
}

/** The catalog this build ships: the datasource definitions the local store is created from. */
const localWarehouseTables = (
	names: ReadonlyArray<string>,
): Effect.Effect<WarehouseTablesOutput, CliNotFoundError> =>
	names.length === 0
		? Effect.succeed({ tables: [...listWarehouseTables()] })
		: Effect.map(Effect.forEach(names, describeLocalTable), (described) => ({ described }))

/**
 * What raw SQL can read: every table, or the columns, sorting key and notes of the named
 * ones. Remote mode asks the workspace, whose catalog can be newer than this build's.
 */
export const warehouseTables = (p: { tables: ReadonlyArray<string> }) =>
	dispatch(
		localWarehouseTables(p.tables),
		({ mcp }) => RemoteMcp.warehouseTables(mcp, p),
		"describe_warehouse_tables",
	)

/** Newest received timestamp per signal, in the hosted `ingest_freshness` tool's shape. */
export type IngestFreshnessResult = McpToolOutput<"ingest_freshness">

export const ingestFreshness = (p: { range: Range }) =>
	Effect.gen(function* () {
		const startMs = parseTimestampMs(p.range.startTime) ?? 0
		const endMs = parseTimestampMs(p.range.endTime) ?? startMs
		// The hosted tool moves the start of a longer window forward without saying so; refuse it in both modes.
		if (Num.subtract(endMs, startMs) > Num.multiply(INGEST_FRESHNESS_MAX_HOURS, 3_600_000)) {
			const maxDays = Num.divideUnsafe(INGEST_FRESHNESS_MAX_HOURS, 24)
			return yield* new CliUsageError({
				message: `freshness covers at most ${maxDays}d`,
				hint: `use --since ${maxDays}d or a shorter --start/--end`,
			})
		}
		return yield* dispatch(
			Effect.map(obsIngestFreshness({ timeRange: p.range }), (out): IngestFreshnessResult => ({
				timeRange: { start: out.timeRange.startTime, end: out.timeRange.endTime },
				probeWindow: { start: out.probeWindow.startTime, end: out.probeWindow.endTime },
				signals: out.signals,
			})),
			({ mcp }) => RemoteMcp.ingestFreshness(mcp, p),
			"ingest_freshness",
		)
	})

/**
 * `errors_by_type` groups by fingerprint and keeps only a service count, so two
 * fingerprints with the same label and message in different services read as
 * duplicates. One fingerprint-keyed lookup names a service for each row.
 */
const localFindErrors = (p: {
	range: Range
	service: Option.Option<string>
	environment: Option.Option<string>
	limit: number
}) =>
	Effect.gen(function* () {
		const rows = yield* obsFindErrors({
			timeRange: p.range,
			...Option.match(p.service, {
				onNone: () => undefined,
				onSome: (service) => ({ service }),
			}),
			...Option.match(p.environment, {
				onNone: () => undefined,
				onSome: (environment) => ({ environment }),
			}),
			limit: p.limit,
		})
		const serviceOf = new Map<string, string>()
		if (rows.length > 0) {
			const executor = yield* WarehouseExecutor
			const issues = yield* executor.compiledQuery(
				CH.compile(
					CH.errorIssuesQuery({
						fingerprintHashes: Arr.map(rows, (r) => r.fingerprintHash),
						...Option.match(p.service, {
							onNone: () => undefined,
							onSome: (service) => ({ services: [service] }),
						}),
						...Option.match(p.environment, {
							onNone: () => undefined,
							onSome: (environment) => ({ deploymentEnvs: [environment] }),
						}),
						limit: rows.length,
					}),
					{ orgId: LOCAL_ORG_ID, startTime: p.range.startTime, endTime: p.range.endTime },
				),
				{ profile: "list", context: "cli.errorServices" },
			)
			for (const issue of issues) serviceOf.set(issue.fingerprintHash, issue.serviceName)
		}
		return Arr.map(rows, (r): ErrorRow => ({ ...r, serviceName: serviceOf.get(r.fingerprintHash) ?? "" }))
	})

export const findErrors = (p: {
	range: Range
	service: Option.Option<string>
	environment: Option.Option<string>
	limit: number
}) => dispatch(localFindErrors(p), ({ mcp }) => RemoteMcp.findErrors(mcp, p), "errors_by_type")

export const errorDetail = (p: {
	fingerprintHash: string
	range: Range
	service: Option.Option<string>
	limit: number
}) =>
	dispatch(
		obsErrorDetail({
			fingerprintHash: p.fingerprintHash,
			timeRange: p.range,
			...Option.match(p.service, {
				onNone: () => undefined,
				onSome: (service) => ({ service }),
			}),
			includeTimeseries: true,
			limit: p.limit,
		}),
		({ mcp }) => RemoteMcp.errorDetail(mcp, p),
		"error_detail_traces",
	)

export const diagnoseService = (p: {
	serviceName: string
	range: Range
	environment: Option.Option<string>
}) =>
	dispatch(
		obsDiagnoseService({
			serviceName: p.serviceName,
			timeRange: p.range,
			...Option.match(p.environment, {
				onNone: () => undefined,
				onSome: (environment) => ({ environment }),
			}),
		}),
		({ mcp }) => RemoteMcp.diagnoseService(mcp, p),
		"diagnose",
	)

export const searchLogs = (p: {
	range: Range
	service: Option.Option<string>
	severity: Option.Option<string>
	search: Option.Option<string>
	traceId: Option.Option<string>
	environment: Option.Option<string>
	limit: number
	offset: number
	includeAttributes: boolean
}) =>
	dispatch(
		obsSearchLogs({
			timeRange: p.range,
			...Option.match(p.service, {
				onNone: () => undefined,
				onSome: (service) => ({ service }),
			}),
			...Option.match(p.severity, {
				onNone: () => undefined,
				onSome: (severity) => ({ severity }),
			}),
			...Option.match(p.search, {
				onNone: () => undefined,
				onSome: (search) => ({ search }),
			}),
			...Option.match(p.traceId, {
				onNone: () => undefined,
				onSome: (traceId) => ({ traceId }),
			}),
			limit: p.limit,
			offset: p.offset,
			includeAttributes: p.includeAttributes,
		}).pipe(withEnvironment(p.environment)),
		// A numeric offset needs the MCP tool, which has no environment filter
		// and no attributes; v2 then explains why --offset is unavailable.
		({ v2, mcp }): Effect.Effect<SearchLogsOutput, EitherFailure<"searchLogs">> =>
			p.offset > 0 && Option.isNone(p.environment) && !p.includeAttributes
				? RemoteMcp.searchLogs(mcp, p)
				: Remote.searchLogs(v2, p),
		"list_logs",
	)

export const mineLogPatterns = (p: {
	range: Range
	service: Option.Option<string>
	severity: Option.Option<string>
	search: Option.Option<string>
	environment: Option.Option<string>
	limit: number
}) =>
	dispatch(
		obsMineLogPatterns({
			timeRange: p.range,
			...Option.match(p.service, {
				onNone: () => undefined,
				onSome: (service) => ({ service }),
			}),
			...Option.match(p.severity, {
				onNone: () => undefined,
				onSome: (severity) => ({ severity }),
			}),
			...Option.match(p.search, {
				onNone: () => undefined,
				onSome: (search) => ({ search }),
			}),
			limit: p.limit,
		}).pipe(withEnvironment(p.environment)),
		// The MCP tool clusters a 10k-log sample server-side, as local mode does;
		// it has no environment filter, so --env falls back to v2's 100-log page.
		({ v2, mcp }): Effect.Effect<MineLogPatternsOutput, EitherFailure<"mineLogPatterns">> =>
			Option.isNone(p.environment) ? RemoteMcp.mineLogPatterns(mcp, p) : Remote.mineLogPatterns(v2, p),
		"list_logs",
	)

export const compareLogPatterns = (p: {
	before: Range
	after: Range
	service: Option.Option<string>
	severity: Option.Option<string>
	search: Option.Option<string>
	environment: Option.Option<string>
	limit: number
}) =>
	dispatch(
		obsCompareLogPatterns({
			before: p.before,
			after: p.after,
			...Option.match(p.service, {
				onNone: () => undefined,
				onSome: (service) => ({ service }),
			}),
			...Option.match(p.severity, {
				onNone: () => undefined,
				onSome: (severity) => ({ severity }),
			}),
			...Option.match(p.search, {
				onNone: () => undefined,
				onSome: (search) => ({ search }),
			}),
			...Option.match(p.environment, {
				onNone: () => undefined,
				onSome: (environment) => ({ environment }),
			}),
			limit: p.limit,
		}),
		({ mcp }) => RemoteMcp.compareLogPatterns(mcp, p),
		"list_logs",
	)

export const findSlowTraces = (p: {
	range: Range
	service: Option.Option<string>
	environment: Option.Option<string>
	limit: number
}) =>
	dispatch(
		obsFindSlowTraces({
			timeRange: p.range,
			...Option.match(p.service, {
				onNone: () => undefined,
				onSome: (service) => ({ service }),
			}),
			...Option.match(p.environment, {
				onNone: () => undefined,
				onSome: (environment) => ({ environment }),
			}),
			limit: p.limit,
		}),
		({ mcp }) => RemoteMcp.findSlowTraces(mcp, p),
		"slow_traces",
	)

const localServiceMap = (p: {
	range: Range
	service: Option.Option<string>
	environment: Option.Option<string>
}) =>
	Effect.gen(function* () {
		const executor = yield* WarehouseExecutor
		const params = { orgId: LOCAL_ORG_ID, startTime: p.range.startTime, endTime: p.range.endTime }
		// With -s, filter inside the query: the org-wide one keeps its top 200 edges first.
		const env = Option.match(p.environment, {
			onNone: () => ({}),
			onSome: (deploymentEnv) => ({ deploymentEnv }),
		})
		const edges = yield* Option.match(p.service, {
			onNone: () =>
				obsServiceMap({
					timeRange: p.range,
					...Option.match(p.environment, {
						onNone: () => undefined,
						onSome: (environment) => ({ environment }),
					}),
				}),
			onSome: (serviceName) =>
				Effect.map(
					executor.compiledQuery(
						CH.compile(
							CH.serviceDependenciesInvolvingServiceQuery({ serviceName, ...env }),
							params,
						),
						{ profile: "aggregation", context: "cli.serviceMapEdges" },
					),
					(rows) =>
						Arr.map(rows, (e): ServiceEdge => ({
							sourceService: e.sourceService,
							targetService: e.targetService,
							callCount: e.callCount,
							errorCount: e.errorCount,
							avgDurationMs: e.avgDurationMs,
							maxDurationMs: e.maxDurationMs,
						})),
				),
		})
		const databases = yield* executor.compiledQuery(
			Option.match(p.service, {
				onNone: () => CH.serviceDbEdgesSQL(env, params),
				onSome: (serviceName) =>
					CH.compile(CH.serviceDbEdgesForServiceQuery({ serviceName, ...env }), params),
			}),
			{ profile: "aggregation", context: "cli.serviceMapDatabases" },
		)
		if (Option.isNone(p.service)) return { edges, databases } satisfies ServiceMapResult
		const external = yield* executor.compiledQuery(
			CH.serviceExternalEdgesSQL({ serviceName: p.service.value, ...env }, params),
			{ profile: "aggregation", context: "cli.serviceMapExternal" },
		)
		return { edges, databases, external } satisfies ServiceMapResult
	})

export const serviceMap = (p: {
	range: Range
	service: Option.Option<string>
	environment: Option.Option<string>
}) =>
	dispatch(
		localServiceMap(p),
		({ v2 }) => Effect.map(Remote.serviceMap(v2, p), (edges): ServiceMapResult => ({ edges })),
		"service_dependencies",
	)

export const attributeKeys = (p: {
	source: AttrSource
	scope: Option.Option<AttrScope>
	service: Option.Option<string>
	range: Range
	limit: number
}) =>
	dispatch(
		obsAttributeKeys({
			source: p.source,
			...Option.match(p.scope, {
				onNone: () => undefined,
				onSome: (scope) => ({ scope }),
			}),
			...Option.match(p.service, {
				onNone: () => undefined,
				onSome: (service) => ({ service }),
			}),
			timeRange: p.range,
			limit: p.limit,
		}),
		({ mcp }) => RemoteMcp.attributeKeys(mcp, p),
		"attribute_keys",
	)

export const attributeValues = (p: {
	key: string
	source: AttrSource
	scope: Option.Option<AttrScope>
	service: Option.Option<string>
	range: Range
	limit: number
}) =>
	dispatch(
		obsAttributeValues({
			source: p.source,
			...Option.match(p.scope, {
				onNone: () => undefined,
				onSome: (scope) => ({ scope }),
			}),
			key: p.key,
			...Option.match(p.service, {
				onNone: () => undefined,
				onSome: (service) => ({ service }),
			}),
			timeRange: p.range,
			limit: p.limit,
		}),
		({ mcp }) => RemoteMcp.attributeValues(mcp, p),
		"attribute_values",
	)

const metricUnit = (metric: TracesMetric): TopOperationRow["unit"] =>
	metric === "count" ? "count" : metric === "error_rate" ? "ratio" : metric === "apdex" ? "score" : "ms"

export const topOperations = (p: {
	serviceName: string
	metric: TracesMetric
	range: Range
	limit: number
}) =>
	dispatch(
		Effect.map(
			obsTopOperations({
				serviceName: p.serviceName,
				metric: p.metric,
				timeRange: p.range,
				limit: p.limit,
			}),
			(rows) =>
				Arr.map(rows, (r): TopOperationRow => ({
					...r,
					metric: p.metric,
					unit: metricUnit(p.metric),
				})),
		),
		({ mcp }) =>
			Effect.map(RemoteMcp.topOperations(mcp, p), (rows) =>
				Arr.map(rows, (r): TopOperationRow => ({
					...r,
					metric: p.metric,
					unit: metricUnit(p.metric),
				})),
			),
		"top_operations",
	)

const asBoolean = (value: unknown): boolean =>
	value === true || value === 1 || value === "1" || value === "true"

export const listMetrics = (p: {
	range: Range
	service: Option.Option<string>
	search: Option.Option<string>
	limit: number
}) =>
	dispatch(
		Effect.gen(function* () {
			const executor = yield* WarehouseExecutor
			const result = yield* executor.query("list_metrics", {
				start_time: p.range.startTime,
				end_time: p.range.endTime,
				...Option.match(p.service, { onNone: () => undefined, onSome: (service) => ({ service }) }),
				...Option.match(p.search, { onNone: () => undefined, onSome: (search) => ({ search }) }),
				limit: p.limit,
			})
			// chDB returns the flag as 0/1; remote mode already returns a boolean.
			return Arr.map(result.data, (m): ListMetricsOutput => ({
				...m,
				isMonotonic: asBoolean(m.isMonotonic),
			}))
		}),
		({ v2 }) => Remote.listMetrics(v2, p),
		"list_metrics",
	)

/**
 * Raw SQL escape hatch against the local chDB store, local mode only.
 * Arbitrary user SQL carries no OrgId guarantee, so it deliberately bypasses
 * the warehouse executor (whose `sqlQuery` enforces the OrgId scoping guard)
 * and posts straight to the single-tenant `/local/query` endpoint.
 */
const executeRawLocalQueryTraced = Effect.fn("WarehouseExecutor.rawQuery", { kind: "client" })(function* (
	sql: string,
	baseUrl: string,
) {
	const startedAtMs = yield* Clock.currentTimeMillis
	yield* Effect.annotateCurrentSpan({
		clientSource: "managed",
		"db.client": "clickhouse",
		"db.system.name": "clickhouse",
		"peer.service": "chdb",
		"warehouse.backend": "chdb",
		"warehouse.route": "raw",
		"warehouse.config_source": "managed",
		"db.query.text": truncateSql(sql, SQL_TRACE_MAX),
		"db.query.length": sql.length,
		"db.query.truncated": sql.length > SQL_TRACE_MAX,
		"db.query.fingerprint": fingerprintSql(sql),
		"query.pipe": "rawSqlQuery",
		"query.context": "cli.rawQuery",
	})
	// This span is the database span; the request underneath adds no `http.client` span.
	const baseHttp = yield* HttpClient.HttpClient
	const http = warehouseHttpClient(baseHttp)
	const rows = yield* executeLocalQuery(sql, baseUrl).pipe(
		Effect.provideService(HttpClient.HttpClient, http),
		Effect.mapError((error) => mapWarehouseError("rawQuery", localDriverError(error))),
		Effect.tapError((error) =>
			Clock.currentTimeMillis.pipe(
				Effect.flatMap((completedAtMs) =>
					Effect.annotateCurrentSpan({
						"db.duration_ms": Num.subtract(completedAtMs, startedAtMs),
						...warehouseFailureAttributes(error),
					}),
				),
			),
		),
		// The user's own SQL is wrong: leave the span as a value so it closes `Ok`.
		Effect.catchTag("@maple/http/errors/WarehouseInvalidSqlError", (error) => Effect.succeed(error)),
	)
	if (isInvalidSql(rows)) return rows
	yield* Effect.annotateCurrentSpan("result.rowCount", rows.length)
	yield* Effect.annotateCurrentSpan("db.response.returned_rows", rows.length)
	const currentTimeMs = yield* Clock.currentTimeMillis
	yield* Effect.annotateCurrentSpan("db.duration_ms", Num.subtract(currentTimeMs, startedAtMs))
	return rows
})

const isInvalidSql = Schema.is(WarehouseInvalidSqlError)

/** Re-raises an invalid-SQL outcome outside the span, so control flow is unchanged. */
const executeRawLocalQuery = (sql: string, baseUrl: string) =>
	executeRawLocalQueryTraced(sql, baseUrl).pipe(
		// @effect-diagnostics-next-line flatMapConditionalToFilterOrFail:off -- filterOrFail's orFailWith sees the unnarrowed value, widening the error
		Effect.flatMap((outcome) => (isInvalidSql(outcome) ? Effect.fail(outcome) : Effect.succeed(outcome))),
	)

/** True when the SQL uses the workspace's macros (`$__orgFilter`, `$__timeFilter(…)`, …). */
const usesMacros = (sql: string): boolean => Str.includes("$__")(sql)

/**
 * Expand the raw-SQL macros exactly as the workspace does, with the local
 * tenant and the command's window, so one query runs in both modes. The same
 * validation applies, which is what makes it portable: the expansion requires
 * `$__orgFilter` remotely, so it does here too.
 */
const expandLocalMacros = (sql: string, range: Range) => {
	// Checked before the traced prepare, so a rejected query never marks a span Error.
	const issue = rawSqlIssue(sql, { workload: "interactive" })
	if (issue !== null) return Effect.fail(new CliUsageError({ message: `SQL rejected: ${issue.message}` }))
	return prepareRawSql({
		sql,
		orgId: LOCAL_ORG_ID,
		startTime: range.startTime,
		endTime: range.endTime,
		granularitySeconds: computeBucketSecondsForRange(range.startTime, range.endTime, "rawSql"),
		workload: "interactive",
	}).pipe(
		Effect.mapBoth({
			onSuccess: (prepared) => prepared.sql,
			onFailure: (error) => new CliUsageError({ message: `SQL rejected: ${error.message}` }),
		}),
	)
}

/**
 * Locally, plain SQL runs as written against the single-tenant store, and SQL
 * that uses macros is expanded first. Remotely, the workspace's `run_sql` tool
 * runs it, which requires `$__orgFilter` and returns at most 100 rows.
 */
export const rawQuery = (p: { sql: string; range: Range }) =>
	Effect.gen(function* () {
		const b = yield* backend
		if (b._tag === "remote") {
			return yield* RemoteMcp.rawQuery(b.mcp, p).pipe(
				Effect.mapError(toWarehouseError("rawSqlQuery")),
				Effect.mapError((error) =>
					// Plain SQL works locally but is refused remotely; say how to fix it.
					!usesMacros(p.sql) && error._tag === "@maple/cli/UsageError"
						? new CliUsageError({
								message: error.message,
								hint: "scope remote SQL with $__orgFilter, e.g. SELECT count() FROM traces WHERE $__orgFilter AND $__timeFilter(Timestamp)",
							})
						: error,
				),
			)
		}
		const sql = usesMacros(p.sql) ? yield* expandLocalMacros(p.sql, p.range) : p.sql
		const rows = yield* executeRawLocalQuery(sql, b.baseUrl).pipe(
			quietUnlessVerbose,
			Effect.mapError((error) => {
				// The server refuses writes, multi-statement batches and table functions.
				const reason = readOnlyRejection(error)
				return reason === undefined
					? localServerFailure(b.baseUrl)(error)
					: new ReadOnlyQueryError({ reason, message: `maple query is read-only: ${reason}` })
			}),
		)
		return { rows } satisfies RemoteMcp.RawQueryResult
	})

// Custom traces analytics share the `group_by_*` presence-flag convention the
// pipe dispatcher expects (see `pipeParamsToTraces*Opts`).
const groupByParam = (groupBy: string): Record<string, string> => {
	switch (groupBy) {
		case "service":
			return { group_by_service: "1" }
		case "span_name":
			return { group_by_span_name: "1" }
		case "status_code":
			return { group_by_status_code: "1" }
		case "http_method":
			return { group_by_http_method: "1" }
		default:
			return {}
	}
}

export const tracesTimeseries = (p: {
	range: Range
	service: Option.Option<string>
	spanName: Option.Option<string>
	groupBy: string
	errorsOnly: boolean
	environment: Option.Option<string>
	bucketSeconds: Option.Option<number>
}) =>
	dispatch(localTracesTimeseries(p), ({ v2 }) => Remote.tracesTimeseries(v2, p), "custom_traces_timeseries")

const localTracesTimeseries = (p: {
	range: Range
	service: Option.Option<string>
	spanName: Option.Option<string>
	groupBy: string
	errorsOnly: boolean
	environment: Option.Option<string>
	bucketSeconds: Option.Option<number>
}) =>
	Effect.gen(function* () {
		const executor = yield* WarehouseExecutor
		const result = yield* executor.query("custom_traces_timeseries", {
			start_time: p.range.startTime,
			end_time: p.range.endTime,
			...Option.match(
				Option.filter(p.bucketSeconds, (seconds) => seconds > 0),
				{
					onNone: () => undefined,
					onSome: (bucket_seconds) => ({ bucket_seconds }),
				},
			),
			...Option.match(p.service, {
				onNone: () => undefined,
				onSome: (service_name) => ({ service_name }),
			}),
			...Option.match(p.spanName, { onNone: () => undefined, onSome: (span_name) => ({ span_name }) }),
			...(p.errorsOnly ? { errors_only: "1" } : undefined),
			...Option.match(p.environment, {
				onNone: () => undefined,
				onSome: (environments) => ({ environments }),
			}),
			...groupByParam(p.groupBy),
		})
		return Arr.map(result.data, (row): Record<string, unknown> => ({ ...row }))
	})

export const tracesBreakdown = (p: {
	range: Range
	service: Option.Option<string>
	spanName: Option.Option<string>
	groupBy: string
	limit: number
	errorsOnly: boolean
	environment: Option.Option<string>
}) => dispatch(localTracesBreakdown(p), ({ v2 }) => Remote.tracesBreakdown(v2, p), "custom_traces_breakdown")

const localTracesBreakdown = (p: {
	range: Range
	service: Option.Option<string>
	spanName: Option.Option<string>
	groupBy: string
	limit: number
	errorsOnly: boolean
	environment: Option.Option<string>
}) =>
	Effect.gen(function* () {
		const executor = yield* WarehouseExecutor
		const result = yield* executor.query("custom_traces_breakdown", {
			start_time: p.range.startTime,
			end_time: p.range.endTime,
			limit: p.limit,
			...Option.match(p.service, {
				onNone: () => undefined,
				onSome: (service_name) => ({ service_name }),
			}),
			...Option.match(p.spanName, { onNone: () => undefined, onSome: (span_name) => ({ span_name }) }),
			...(p.errorsOnly ? { errors_only: "1" } : undefined),
			...Option.match(p.environment, {
				onNone: () => undefined,
				onSome: (environments) => ({ environments }),
			}),
			...groupByParam(p.groupBy),
		})
		return Arr.map(result.data, (row): Record<string, unknown> => ({ ...row }))
	})

export const compareServiceOverview = (p: {
	current: Range
	previous: Range
	environment: Option.Option<string>
}) =>
	dispatch(
		localCompareServiceOverview(p),
		({ mcp }) => RemoteMcp.compareServiceOverview(mcp, p),
		"service_overview_compare",
	)

const localCompareServiceOverview = (p: {
	current: Range
	previous: Range
	environment: Option.Option<string>
}) =>
	Effect.gen(function* () {
		const executor = yield* WarehouseExecutor
		const result = yield* executor.query("service_overview_compare", {
			current_start_time: p.current.startTime,
			current_end_time: p.current.endTime,
			previous_start_time: p.previous.startTime,
			previous_end_time: p.previous.endTime,
			...Option.match(p.environment, {
				onNone: () => undefined,
				onSome: (environments) => ({ environments }),
			}),
		})
		const rows: ReadonlyArray<CompareRow> = result.data
		return rows
	})

const localServiceHasTelemetry = (service: string, range: Range) =>
	Effect.gen(function* () {
		const executor = yield* WarehouseExecutor
		const rows = yield* executor.compiledQuery(
			CH.compile(
				CH.servicePresenceQuery({ serviceName: service }),
				{ orgId: LOCAL_ORG_ID, startTime: range.startTime, endTime: range.endTime },
				{ rowSchema: CH.servicePresenceRowSchema },
			),
			{ profile: "list", context: "cli.servicePresence" },
		)
		return Arr.some(rows, (r) => r.spanCount > 0)
	})

/**
 * Whether one service has trace telemetry in the window. Scoped to that service,
 * so unlike `knownServices` it is not limited to the busiest page of services.
 */
export const serviceHasTelemetry = (service: string, range: Range) =>
	Str.trim(service) === ""
		? Effect.succeed(false)
		: dispatch(
				localServiceHasTelemetry(service, range),
				({ v2 }) => Remote.serviceHasTelemetry(v2, { service, range }),
				"service_presence",
			)

/** Service names with trace telemetry in the window, busiest first. */
export const knownServices = (range: Range) =>
	Effect.map(listServices({ range, environment: Option.none() }), (services) =>
		Arr.map(
			[...services].sort((a, b) => Num.subtract(b.throughput, a.throughput)),
			(s) => s.name,
		),
	)

const NICE_BUCKETS = [60, 300, 600, 900, 1800, 3600, 7200, 21_600, 43_200, 86_400]

/** A bucket size giving roughly `points` buckets over the window, rounded to a readable step. */
export const bucketSecondsFor = (range: Range, points = 60): number => {
	const startMs = parseTimestampMs(range.startTime) ?? 0
	const endMs = parseTimestampMs(range.endTime) ?? startMs
	const target = Num.divideUnsafe(Num.divideUnsafe(Num.subtract(endMs, startMs), 1000), points)
	return Option.getOrElse(
		Arr.findFirst(NICE_BUCKETS, (b) => b >= target),
		() => 86_400,
	)
}

export interface MetricSeriesInput {
	readonly name: string
	readonly range: Range
	readonly bucketSeconds: number
	readonly service: Option.Option<string>
	readonly environment: Option.Option<string>
}

/** A found metric's series, or the catalog names that matched the search when it was not found. */
export type MetricSeriesResult =
	| { readonly _tag: "found"; readonly output: MetricSeriesOutput }
	| { readonly _tag: "missing"; readonly similar: ReadonlyArray<string> }

const isMetricType = Schema.is(MetricType)

const unplottable = (name: string, metricType: string) =>
	new CliUsageError({ message: `metric ${name} is a ${metricType}, which has no value timeseries` })

const localMetricSeries = (p: MetricSeriesInput) =>
	Effect.gen(function* () {
		const executor = yield* WarehouseExecutor
		const window = { orgId: LOCAL_ORG_ID, startTime: p.range.startTime, endTime: p.range.endTime }
		const catalogOf = (name: { readonly exactName: string } | { readonly search: string }) =>
			executor.compiledQuery(
				CH.compile(
					CH.listMetricsQuery({
						...name,
						...Option.match(p.service, {
							onNone: () => undefined,
							onSome: (serviceName) => ({ serviceName }),
						}),
						limit: 50,
					}),
					window,
				),
				{ profile: "list", context: "cli.metricEntry" },
			)
		// By exact name: 50 newer names that contain this one would push it off a search's page.
		const exact = yield* catalogOf({ exactName: p.name })
		const found = Arr.head(exact)
		if (Option.isNone(found)) {
			const catalog = yield* catalogOf({ search: p.name })
			return {
				_tag: "missing",
				similar: [...new Set(Arr.map(catalog, (m) => m.metricName))],
			} satisfies MetricSeriesResult
		}
		const entry = found.value
		const metricType = entry.metricType
		if (!isMetricType(metricType)) return yield* unplottable(p.name, metricType)
		const isMonotonic = asBoolean(entry.isMonotonic)
		// Monotonic counters read as a per-second rate; everything else as the bucket average.
		const rate = metricType === "sum" && isMonotonic
		const series = {
			groupBy: ["service"],
			seriesLimit: 20,
			...Option.match(p.service, {
				onNone: () => undefined,
				onSome: (serviceName) => ({ serviceName }),
			}),
			...Option.match(p.environment, {
				onNone: () => undefined,
				onSome: (environment) => ({ environments: [environment] }),
			}),
		}
		const params = { ...window, bucketSeconds: p.bucketSeconds, metricName: p.name }
		const options = { profile: "aggregation", context: "cli.metricSeries" } as const
		const points = rate
			? yield* Effect.map(
					executor.compiledQuery(
						CH.compile(
							CH.metricsTimeseriesRateQuery({
								metric: "rate",
								metricName: p.name,
								bucketSeconds: p.bucketSeconds,
								...series,
							}),
							params,
						),
						options,
					),
					(rows) =>
						Arr.map(rows, (r) => ({
							bucket: DateTime.formatIso(r.bucket),
							service: r.groupName,
							value: r.value,
						})),
				)
			: yield* Effect.map(
					executor.compiledQuery(
						CH.compile(
							CH.metricsTimeseriesQuery({ metric: "avg", metricType, ...series }),
							params,
						),
						options,
					),
					(rows) =>
						Arr.map(rows, (r) => ({
							bucket: DateTime.formatIso(r.bucket),
							service: r.groupName,
							value: r.value,
						})),
				)
		return {
			_tag: "found",
			output: {
				metricName: p.name,
				metricType,
				unit: entry.metricUnit,
				isMonotonic,
				aggregation: rate ? "rate" : "avg",
				bucketSeconds: p.bucketSeconds,
				points,
			},
		} satisfies MetricSeriesResult
	})

const remoteMetricSeries = (client: MapleV2Client, p: MetricSeriesInput) =>
	Effect.gen(function* () {
		if (Option.isSome(p.environment)) {
			return yield* unsupportedInRemote(
				"metrics_timeseries",
				"/v2/metrics/timeseries has no deployment-environment filter.",
			)
		}
		const list = yield* Remote.listMetrics(client, {
			range: p.range,
			search: Option.liftPredicate(p.name, Str.isNonEmpty),
			service: p.service,
			limit: 100,
		})
		const found = Arr.findFirst(list, (m) => m.metricName === p.name)
		if (Option.isNone(found)) {
			return {
				_tag: "missing",
				similar: [...new Set(Arr.map(list, (m) => m.metricName))],
			} satisfies MetricSeriesResult
		}
		const entry = found.value
		const metricType = entry.metricType
		if (!isMetricType(metricType)) return yield* unplottable(p.name, metricType)
		const isMonotonic = asBoolean(entry.isMonotonic)
		const rate = metricType === "sum" && isMonotonic
		const points = yield* Remote.metricTimeseries(client, {
			range: p.range,
			name: p.name,
			metricType,
			aggregation: rate ? "rate" : "avg",
			bucketSeconds: p.bucketSeconds,
			service: p.service,
		})
		return {
			_tag: "found",
			output: {
				metricName: p.name,
				metricType,
				unit: entry.metricUnit,
				isMonotonic,
				aggregation: rate ? "rate" : "avg",
				bucketSeconds: p.bucketSeconds,
				points,
			},
		} satisfies MetricSeriesResult
	})

export const metricSeries = (p: MetricSeriesInput) =>
	dispatch(localMetricSeries(p), ({ v2 }) => remoteMetricSeries(v2, p), "metrics_timeseries")

export interface MetricExemplarsInput {
	readonly name: string
	readonly range: Range
	readonly bucketSeconds: number
	readonly service: Option.Option<string>
	readonly environment: Option.Option<string>
	readonly perBucket: number
	readonly limit: number
}

/** The traces behind a metric's highest values: its exemplars, a few per time bucket. */
export const metricExemplars = (p: MetricExemplarsInput) =>
	dispatch(
		obsMetricExemplars({
			metricName: p.name,
			timeRange: p.range,
			bucketSeconds: p.bucketSeconds,
			...Option.match(p.service, { onNone: () => undefined, onSome: (service) => ({ service }) }),
			...Option.match(p.environment, {
				onNone: () => undefined,
				onSome: (environment) => ({ environment }),
			}),
			perBucket: p.perBucket,
			limit: p.limit,
		}),
		({ mcp }) => RemoteMcp.metricExemplars(mcp, p),
		"metric_exemplars",
	)

/** A parsed PromQL query over its evaluation grid (see `core/promql.ts`). */
export const promqlQuery = (p: {
	query: string
	expr: Expr
	window: PromqlWindow
	step: Option.Option<string>
}) =>
	dispatch(
		Effect.map(runLocalPromql(p.expr, p.window), (result) => toPromqlOutput(p.query, p.window, result)),
		({ mcp }) =>
			RemoteMcp.queryPromql(mcp, {
				query: p.query,
				range: p.window.range,
				step: p.step,
				instant: p.window.stepMs === 0,
			}),
		"query_promql",
	)

/** Prometheus metric names with data in the window, sorted. */
export const promqlMetricNames = (p: { range: Range }) =>
	dispatch(
		localPromqlMetricNames({
			startMs: parseTimestampMs(p.range.startTime) ?? 0,
			endMs: parseTimestampMs(p.range.endTime) ?? 0,
		}),
		({ v2 }) => Remote.promqlMetricNames(v2, p),
		"promql_metric_names",
	)

/** End users and product events live in a workspace's users directory: remote only. */
export const listUsers = (p: Parameters<typeof RemoteMcp.listUsers>[1]) =>
	dispatch(unsupportedInLocal("list_users"), ({ mcp }) => RemoteMcp.listUsers(mcp, p), "list_users")

export const inspectUser = (p: Parameters<typeof RemoteMcp.inspectUser>[1]) =>
	dispatch(unsupportedInLocal("inspect_user"), ({ mcp }) => RemoteMcp.inspectUser(mcp, p), "inspect_user")

export const listProductEvents = (p: Parameters<typeof RemoteMcp.listProductEvents>[1]) =>
	dispatch(
		unsupportedInLocal("list_product_events"),
		({ mcp }) => RemoteMcp.listProductEvents(mcp, p),
		"list_product_events",
	)

export const listMcpServers = (p: Parameters<typeof RemoteMcp.listMcpServers>[1]) =>
	dispatch(
		unsupportedInLocal("list_mcp_servers"),
		({ mcp }) => RemoteMcp.listMcpServers(mcp, p),
		"list_mcp_servers",
	)

export const getMcpServerOverview = (p: Parameters<typeof RemoteMcp.getMcpServerOverview>[1]) =>
	dispatch(
		unsupportedInLocal("get_mcp_server_overview"),
		({ mcp }) => RemoteMcp.getMcpServerOverview(mcp, p),
		"get_mcp_server_overview",
	)

/** Alert rules run in a workspace, so their incidents are remote only. */
export const listAlertIncidents = (p: Parameters<typeof Remote.listAlertIncidents>[1]) =>
	dispatch(
		unsupportedInLocal("list_alert_incidents"),
		({ v2 }) => Remote.listAlertIncidents(v2, p),
		"list_alert_incidents",
	)

export const respondToAlertIncident = (p: Parameters<typeof Remote.respondToAlertIncident>[1]) =>
	dispatch(
		unsupportedInLocal("respond_to_alert_incident"),
		({ v2 }) => Remote.respondToAlertIncident(v2, p),
		"respond_to_alert_incident",
	)
