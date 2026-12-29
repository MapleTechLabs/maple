/**
 * Reads the dashboard's internal transport and the public v2 API both serve, so one function
 * (and one cache key) answers both clients. Perf work on either surface lands on both.
 */
import type {
	ServiceEndpointsRequest,
	ServiceHealthBaselineRequest,
	ServiceHealthSnapshotRequest,
	ServiceOperationsRequest,
	TenantContext,
} from "@maple/domain/http"
import {
	CH,
	baselineWarehouseCapabilities,
	formatWarehouseDateTime,
	parseWarehouseDateTime,
} from "@maple/query-engine"
import { makeDirectRouteCachePolicy, type QueryEngineDirectError } from "@maple/query-engine/runtime"
import { Queries, type QueryDefinition } from "@maple/query-engine/registry"
import {
	Number as Num,
	Cause,
	Clock,
	DateTime,
	type Duration,
	Effect,
	Option,
	Schema,
	Array as Arr,
} from "effect"
import { partitionWindowAround } from "@maple/backend-core/queries/query-helpers"
import { makeQueryRunners, type QueryRunnerDeps } from "@maple/backend-core/queries/query-runner"
import {
	isMissingServiceApiColumns,
	isMissingServiceOperationsRollup,
} from "@maple/backend-core/warehouse/missing-table"
import { traceCacheTtlSeconds } from "@maple/backend-core/warehouse/trace-detail-cache"

/** Sets one attribute on a span chosen by the caller. */
export type SpanAnnotator = (key: string, value: string | boolean) => Effect.Effect<void>

const annotateCurrent: SpanAnnotator = (key, value) => Effect.annotateCurrentSpan(key, value)

/**
 * The span current at the call site, so work that later runs inside `cachedDirect` still
 * labels the request's span rather than the cache's.
 */
const callerSpanAnnotator: Effect.Effect<SpanAnnotator> = Effect.option(Effect.currentSpan).pipe(
	Effect.map((span) =>
		Option.match(span, {
			onNone: () => annotateCurrent,
			onSome:
				(current): SpanAnnotator =>
				(key, value) =>
					Effect.sync(() => current.attribute(key, value)),
		}),
	),
)

/**
 * Labels a failed step on the route span. The typed error channel threads through unchanged,
 * so HTTP status mapping stays accurate.
 */
export const mapExecError = <A, E, R>(
	effect: Effect.Effect<A, E, R>,
	context: string,
	annotate: SpanAnnotator = annotateCurrent,
): Effect.Effect<A, E, R> =>
	effect.pipe(
		Effect.tapCause((cause) =>
			Cause.hasInterruptsOnly(cause)
				? Effect.void
				: annotate("maple.query_engine.failed_step", context),
		),
	)

/**
 * Read a rollup table, degrading to the raw-source query on a cluster that does not have it
 * (a BYO cluster whose admin never applied the perf migrations). Error recovery, not a switch.
 * Not an `Effect.fn`: that would add a span, and the fallback annotation belongs on the caller's.
 */
export const makeRollupFallback =
	(detect: (error: QueryEngineDirectError) => boolean, warning: string) =>
	<A, P, E extends QueryEngineDirectError, R>(
		rollup: (tenant: TenantContext, payload: P) => Effect.Effect<A, E, R>,
		raw: (tenant: TenantContext, payload: P) => Effect.Effect<A, E, R>,
		tenant: TenantContext,
		payload: P,
		annotate: SpanAnnotator = annotateCurrent,
	): Effect.Effect<A, E, R> =>
		rollup(tenant, payload).pipe(
			Effect.catchIf(detect, () =>
				Effect.gen(function* () {
					yield* Effect.logWarning(warning).pipe(Effect.annotateLogs({ orgId: tenant.orgId }))
					yield* annotate("query.rollup.fallback", true)
					return yield* raw(tenant, payload)
				}),
			),
		)

/**
 * Run a decoration read under a budget shorter than its request's, so one slow layer
 * cannot fail the whole page. Past it the read is interrupted and `empty` stands in,
 * flagged `timedOut` for the client to say so.
 */
export const withinBudget = <A, E, R>(
	read: Effect.Effect<A, E, R>,
	budget: Duration.Input,
	empty: A,
	context: { readonly orgId: string; readonly layer: string },
): Effect.Effect<{ readonly value: A; readonly timedOut: boolean }, E, R> =>
	read.pipe(
		Effect.timeoutOption(budget),
		Effect.tap((result) =>
			Option.isSome(result)
				? Effect.void
				: Effect.logWarning("Read exceeded its budget; returning it empty").pipe(
						Effect.annotateLogs(context),
						Effect.andThen(Effect.annotateCurrentSpan("maple.read.timed_out", context.layer)),
					),
		),
		Effect.map((result) =>
			Option.isSome(result)
				? { value: result.value, timedOut: false }
				: { value: empty, timedOut: true },
		),
	)

const withServiceOperationsFallback = makeRollupFallback(
	isMissingServiceOperationsRollup,
	"service_operations rollup is absent on this cluster; reading raw traces. Apply ClickHouse schema to restore the fast path.",
)

// The API tab's reads also degrade when the rollups exist but predate migration 0048.
export const withServiceApiFallback = makeRollupFallback(
	(error) => isMissingServiceOperationsRollup(error) || isMissingServiceApiColumns(error),
	"service_operations rollup lacks migration 0048; reading raw traces. Apply ClickHouse schema to restore the fast path.",
)

/** Operation rows are cached this long, keyed on the request payload. */
const SERVICE_OPERATIONS_CACHE_SECONDS = 30

const HOUR_MS = 3_600_000
// Most traces opened without a timestamp are still recent, so the last 48h are probed first
// (~2 daily partitions); only older traces fall back to the every-partition probe.
const PROBE_RECENT_WINDOW_MS = Num.multiply(48, HOUR_MS)
/** A trace not found yet may be ingesting, so its empty answer is barely cached. */
const EMPTY_TRACE_TTL_SECONDS = 1

/** Bumped when the cached span-hierarchy value changed: now capped rows, the flag and the count. */
const SPAN_HIERARCHY_CACHE_VERSION = 3
/** How far either side of a caller's window the index is checked for more of the trace. */
const WINDOW_CHECK_REACH_MS = Num.multiply(24, HOUR_MS)
/** The window check is one pruned index seek; past this it reads as "the trace fits". */
const WINDOW_CHECK_BUDGET: Duration.Input = "2 seconds"
// The engine stops a request at 30 s. The optional steps of a trace read end before that, measured
// from the request's start, so the spans already in hand still get back: the count first, so a
// wide read's own count never races the wide read's deadline.
const SPAN_COUNT_DEADLINE_MS = 22_000
const WIDE_READ_DEADLINE_MS = 24_000

/** `effect` until `deadlineMs` on the clock: None, and a warning naming `step`, when it is still running then. */
const untilDeadline = <A, E, R>(effect: Effect.Effect<A, E, R>, deadlineMs: number, step: string) =>
	Effect.flatMap(Clock.currentTimeMillis, (nowMs) =>
		effect.pipe(
			Effect.timeoutOption(Num.ReducerMax.combine(0, Num.subtract(deadlineMs, nowMs))),
			Effect.tap((answer) =>
				Option.isNone(answer) ? Effect.logWarning(`${step} hit its deadline`) : Effect.void,
			),
		),
	)

interface TraceWindow {
	readonly startTime: string
	readonly endTime: string
}

export interface SparklinePoint {
	readonly bucket: string
	readonly count: number
}

export interface OperationRow {
	readonly spanName: string
	readonly spanCount: number
	readonly estimatedSpanCount: number
	readonly errorCount: number
	readonly estimatedErrorCount: number
	readonly errorRate: number
	readonly avgDurationMs: number
	readonly p50DurationMs: number
	readonly p95DurationMs: number
	readonly p99DurationMs: number
	readonly sparkline: ReadonlyArray<SparklinePoint>
}

export interface SpanHierarchyInput {
	readonly traceId: string
	readonly spanId?: string | undefined
	readonly startTime?: string | undefined
	readonly endTime?: string | undefined
}

/** The minute-grain sparkline bucket the dashboard derives for a window (about 50 buckets). */
export const operationsSparklineBucketSeconds = (startTime: string, endTime: string): number => {
	const windowSeconds = Num.ReducerMax.combine(
		0,
		Num.divideUnsafe(
			Num.subtract(parseWarehouseDateTime(endTime), parseWarehouseDateTime(startTime)),
			1000,
		),
	)
	return Num.multiply(
		Num.ReducerMax.combine(1, Num.round(Num.divideUnsafe(Num.divideUnsafe(windowSeconds, 50), 60), 0)),
		60,
	)
}

/** Whole minutes, or whole hours from an hour up: only hours read the rollup that outlives the minutes. */
export const rollupBucketSeconds = (requested: number): number => {
	const grain = requested < 3600 ? 60 : 3600
	return Num.multiply(Num.ReducerMax.combine(1, Num.round(Num.divideUnsafe(requested, grain), 0)), grain)
}

const lastSpanEndMs = (
	rows: ReadonlyArray<{ readonly startTime: DateTime.Utc; readonly durationMs: number }>,
): number =>
	Arr.reduce(rows, 0, (latest, row) =>
		Num.ReducerMax.combine(latest, Num.sum(DateTime.toEpochMillis(row.startTime), row.durationMs)),
	)

export const makeDashboardReads = (deps: QueryRunnerDeps) => {
	const { queryEngine } = deps
	const { runQuery, runQueryFirst } = makeQueryRunners(deps)

	/**
	 * Summary + per-row sparkline for the operation rollup, shared by the Operations tab (every
	 * span) and the API tab (HTTP endpoints only). Both reads degrade per-org on UNKNOWN_TABLE.
	 */
	const operationRowsWithSparklines = (
		tenant: TenantContext,
		payload: ServiceOperationsRequest,
		queries: {
			readonly summary: QueryDefinition<ServiceOperationsRequest, CH.ServiceOperationsSummaryOutput>
			readonly summaryRaw: QueryDefinition<ServiceOperationsRequest, CH.ServiceOperationsSummaryOutput>
			readonly label: string
			/** The API tab draws no sparkline, so it skips the second warehouse query. */
			readonly sparklines: boolean
		},
		annotate: SpanAnnotator,
	) =>
		Effect.gen(function* () {
			const toNumber = (value: unknown) => Number(value ?? 0)
			const summaryRows = yield* mapExecError(
				withServiceOperationsFallback(
					(t, pl) => runQuery(queries.summary, t, pl),
					(t, pl) => runQuery(queries.summaryRaw, t, pl),
					tenant,
					payload,
					annotate,
				),
				`${queries.label} query failed`,
				annotate,
			)
			if (summaryRows.length === 0) return []

			const toRow = (
				row: (typeof summaryRows)[number],
				sparkline: ReadonlyArray<SparklinePoint>,
			): OperationRow => ({
				spanName: row.spanName,
				spanCount: toNumber(row.spanCount),
				estimatedSpanCount: toNumber(row.estimatedSpanCount),
				errorCount: toNumber(row.errorCount),
				estimatedErrorCount: toNumber(row.estimatedErrorCount),
				errorRate: toNumber(row.errorRate),
				avgDurationMs: toNumber(row.avgDurationMs),
				p50DurationMs: toNumber(row.p50DurationMs),
				p95DurationMs: toNumber(row.p95DurationMs),
				p99DurationMs: toNumber(row.p99DurationMs),
				sparkline,
			})

			if (!queries.sparklines) return Arr.map(summaryRows, (row) => toRow(row, []))

			const spanNames = Arr.map(summaryRows, (row) => row.spanName)
			const requestedBucketSeconds = "bucketSeconds" in payload ? payload.bucketSeconds : undefined
			const bucketSeconds = rollupBucketSeconds(
				requestedBucketSeconds ??
					operationsSparklineBucketSeconds(payload.startTime, payload.endTime),
			)
			const timeseriesRows = yield* mapExecError(
				withServiceOperationsFallback(
					(t, pl) => runQuery(Queries.serviceOperationsTimeseries, t, pl),
					(t, pl) => runQuery(Queries.serviceOperationsTimeseriesRaw, t, pl),
					tenant,
					{ ...payload, spanNames, bucketSeconds },
					annotate,
				),
				"serviceOperationsTimeseries query failed",
				annotate,
			)

			const sparklines = Arr.reduce(timeseriesRows, new Map<string, SparklinePoint[]>(), (map, row) => {
				const points = map.get(row.spanName) ?? []
				points.push({ bucket: DateTime.formatIso(row.bucket), count: toNumber(row.count) })
				return map.set(row.spanName, points)
			})

			return Arr.map(summaryRows, (row) => toRow(row, sparklines.get(row.spanName) ?? []))
		})

	const operationsQueries = {
		summary: Queries.serviceOperationsSummary,
		summaryRaw: Queries.serviceOperationsSummaryRaw,
		label: "serviceOperations",
	} as const

	/** The service detail Operations list, edge-cached for 30s on the request payload. */
	const serviceOperations = (tenant: TenantContext, payload: ServiceOperationsRequest) =>
		Effect.flatMap(callerSpanAnnotator, (annotate) =>
			queryEngine.cachedDirect(
				tenant,
				"serviceOperations",
				payload,
				operationRowsWithSparklines(
					tenant,
					payload,
					{ ...operationsQueries, sparklines: true },
					annotate,
				),
				SERVICE_OPERATIONS_CACHE_SECONDS,
			),
		)

	/** The Operations summary alone, uncached: the fallback when the sparkline read fails. */
	const serviceOperationsSummary = (tenant: TenantContext, payload: ServiceOperationsRequest) =>
		Effect.flatMap(callerSpanAnnotator, (annotate) =>
			operationRowsWithSparklines(
				tenant,
				payload,
				{ ...operationsQueries, sparklines: false },
				annotate,
			),
		)

	/**
	 * The service detail API tab: HTTP endpoints with their status and body counters, no
	 * sparklines. Its own cache key: the rows gained fields, so older cached rows never serve.
	 */
	const serviceEndpoints = (tenant: TenantContext, payload: ServiceEndpointsRequest) =>
		Effect.flatMap(callerSpanAnnotator, (annotate) =>
			queryEngine.cachedDirect(
				tenant,
				"serviceEndpointsHttp",
				payload,
				mapExecError(
					withServiceApiFallback(
						(t, pl) => runQuery(Queries.serviceEndpointsSummary, t, pl),
						(t, pl) => runQuery(Queries.serviceEndpointsSummaryRaw, t, pl),
						tenant,
						payload,
						annotate,
					),
					"serviceEndpoints query failed",
					annotate,
				).pipe(
					Effect.map((rows) =>
						Arr.map(rows, (row) => ({
							spanName: row.spanName,
							spanCount: row.spanCount,
							estimatedSpanCount: row.estimatedSpanCount,
							errorCount: row.errorCount,
							estimatedErrorCount: row.estimatedErrorCount,
							errorRate: row.errorRate,
							avgDurationMs: row.avgDurationMs,
							p50DurationMs: row.p50DurationMs,
							p95DurationMs: row.p95DurationMs,
							p99DurationMs: row.p99DurationMs,
							httpClassifiedSpanCount: row.httpClassifiedSpanCount,
							httpStatusCount: row.httpStatusCount,
							http4xxCount: row.http4xxCount,
							http5xxCount: row.http5xxCount,
							requestBodyBytes: row.requestBodyBytes,
							requestBodyCount: row.requestBodyCount,
						})),
					),
				),
				SERVICE_OPERATIONS_CACHE_SECONDS,
			),
		)

	/**
	 * `traces` is partitioned by day, so a hierarchy read with no time predicate seeks every
	 * retained partition. A probe finds the trace's first and last span and the read covers
	 * them with an hour either side; an unknown trace gets no window.
	 */
	const probedWindow = (tenant: TenantContext, traceId: string, nowMs: number) =>
		Effect.gen(function* () {
			const cutoffMs = Num.subtract(nowMs, PROBE_RECENT_WINDOW_MS)
			const recent = yield* runQueryFirst(Queries.spanHierarchyProbeRecent, tenant, {
				traceId,
				startTime: formatWarehouseDateTime(cutoffMs),
			})
			// The recent probe cannot see rows before its cutoff, so a start near it may be late.
			const settledRecent =
				recent !== null && DateTime.toEpochMillis(recent.timestamp) >= Num.sum(cutoffMs, HOUR_MS)
					? recent
					: null
			const probe =
				settledRecent ?? (yield* runQueryFirst(Queries.spanHierarchyProbe, tenant, { traceId }))
			if (probe === null) return {}
			return {
				startTime: partitionWindowAround(DateTime.formatIso(probe.timestamp)).startTime,
				endTime: partitionWindowAround(DateTime.formatIso(probe.endTimestamp)).endTime,
			}
		})

	/**
	 * The caller's window grown to the trace's index bounds (a day either side is checked), when
	 * the trace runs past it. `wider` is None when it fits, or on a failed or slow lookup (then
	 * `isChecked` is false): the check never holds or fails the read.
	 */
	const widerWindow = (tenant: TenantContext, traceId: string, window: TraceWindow) => {
		const startMs = parseWarehouseDateTime(window.startTime)
		const endMs = parseWarehouseDateTime(window.endTime)
		const grown = (firstMs: number, lastMs: number): Option.Option<TraceWindow> =>
			firstMs >= startMs && lastMs <= endMs
				? Option.none()
				: Option.some({
						startTime: formatWarehouseDateTime(
							Num.ReducerMin.combine(startMs, Num.subtract(firstMs, HOUR_MS)),
						),
						endTime: formatWarehouseDateTime(
							Num.ReducerMax.combine(endMs, Num.sum(lastMs, HOUR_MS)),
						),
					})
		return runQueryFirst(Queries.spanHierarchyProbeRecent, tenant, {
			traceId,
			startTime: formatWarehouseDateTime(Num.subtract(startMs, WINDOW_CHECK_REACH_MS)),
			endTime: formatWarehouseDateTime(Num.sum(endMs, WINDOW_CHECK_REACH_MS)),
		}).pipe(
			Effect.timeoutOption(WINDOW_CHECK_BUDGET),
			Effect.tap((answer) =>
				Option.isNone(answer) ? Effect.logWarning("trace window check hit its budget") : Effect.void,
			),
			Effect.map((answer) => ({
				isChecked: Option.isSome(answer),
				wider: Option.flatMap(Option.flatMap(answer, Option.fromNullishOr), (bounds) =>
					grown(
						DateTime.toEpochMillis(bounds.timestamp),
						DateTime.toEpochMillis(bounds.endTimestamp),
					),
				),
			})),
			Effect.tapError((error) => Effect.logWarning("trace window check failed", error)),
			Effect.orElseSucceed(() => ({ isChecked: false, wider: Option.none<TraceWindow>() })),
		)
	}

	/** The stored span count of a trace inside `window`. None when the count fails or is still running at `deadlineMs`. */
	const countSpans = (
		tenant: TenantContext,
		scoped: Partial<TraceWindow> & { readonly traceId: string },
		deadlineMs: number,
	) =>
		untilDeadline(
			runQueryFirst(Queries.spanHierarchyCount, tenant, scoped),
			deadlineMs,
			"trace span count",
		).pipe(
			Effect.map((answer) =>
				Option.map(Option.flatMap(answer, Option.fromNullishOr), (row) => row.spanCount),
			),
			Effect.tapError((error) => Effect.logWarning("trace span count failed", error)),
			Effect.orElseSucceed((): Option.Option<number> => Option.none()),
		)

	/**
	 * The spans inside `window` (every partition without one), up to the cap, and the stored
	 * span count there. A failed or slow count on a capped read leaves the count unknown, not
	 * the trace. `startedMs` is when the request began.
	 */
	const readSpans = (
		tenant: TenantContext,
		payload: SpanHierarchyInput,
		window: Partial<TraceWindow>,
		startedMs: number,
	) =>
		Effect.gen(function* () {
			const scoped = { traceId: payload.traceId, ...window }
			const read = yield* runQuery(Queries.spanHierarchy, tenant, { ...scoped, spanId: payload.spanId })
			if (read.length <= CH.SPAN_HIERARCHY_MAX_SPANS)
				return { rows: read, truncated: false, totalSpanCount: read.length }
			const counted = yield* countSpans(tenant, scoped, Num.sum(startedMs, SPAN_COUNT_DEADLINE_MS))
			return {
				rows: read.slice(0, CH.SPAN_HIERARCHY_MAX_SPANS),
				truncated: true,
				totalSpanCount: Option.getOrNull(counted),
			}
		})

	/**
	 * The spans of one trace, up to `SPAN_HIERARCHY_MAX_SPANS`, whether the window read holds
	 * more, and how many it holds (`undefined` when not counted, or not known to be the whole trace).
	 * The probes run inside the cache's compute, so a hit costs no warehouse read at all.
	 */
	const spanHierarchy = (tenant: TenantContext, payload: SpanHierarchyInput) =>
		Effect.gen(function* () {
			const nowMs = yield* Clock.currentTimeMillis
			// The cache stores rows through the query's row codec, so a hit returns the same
			// `DateTime.Utc` start times a miss does.
			const rowSchema = yield* Queries.spanHierarchy
				.compile(payload, tenant.orgId, baselineWarehouseCapabilities())
				.pipe(
					Effect.map((compiled) => compiled.rowSchema),
					Effect.orElseSucceed(() => undefined),
				)
			const callerWindow =
				payload.startTime != null && payload.endTime != null
					? { startTime: payload.startTime, endTime: payload.endTime }
					: undefined
			const probedRead = Effect.flatMap(probedWindow(tenant, payload.traceId, nowMs), (window) =>
				readSpans(tenant, payload, window, nowMs),
			)
			// A hinted link covers an hour either side. The index check runs beside the read, so a
			// trace that fits pays no extra round trip; one that ran longer is read again, wider.
			const hintedRead = (window: TraceWindow) =>
				Effect.gen(function* () {
					const [hinted, { isChecked, wider }] = yield* Effect.all(
						[
							readSpans(tenant, payload, window, nowMs),
							widerWindow(tenant, payload.traceId, window),
						],
						{ concurrency: 2 },
					)
					if (!isChecked) {
						// Unchecked, an empty window is no proof of a missing trace, nor a part of its total.
						if (hinted.rows.length === 0) return yield* probedRead
						return { ...hinted, totalSpanCount: null }
					}
					if (Option.isNone(wider)) return hinted
					// Past the cap already: a wider read could only be past it too, so it is only counted.
					if (hinted.truncated) {
						const counted = yield* countSpans(
							tenant,
							{ traceId: payload.traceId, ...wider.value },
							Num.sum(nowMs, WIDE_READ_DEADLINE_MS),
						)
						// The hinted count covers part of the trace: without the wider one there is no total.
						return { ...hinted, totalSpanCount: Option.getOrNull(counted) }
					}
					// The hinted spans are already in hand: a failed or slow wide read must not lose them.
					const wide = yield* untilDeadline(
						readSpans(tenant, payload, wider.value, nowMs),
						Num.sum(nowMs, WIDE_READ_DEADLINE_MS),
						"widened trace read",
					).pipe(
						Effect.tapError((error) => Effect.logWarning("widened trace read failed", error)),
						Effect.option,
						Effect.map(Option.flatten),
					)
					// They are part of a longer trace, so it is cut, and their number is not the trace's.
					if (Option.isNone(wide)) return { ...hinted, truncated: true, totalSpanCount: null }
					// Past the cap the wide read holds only the trace's earliest spans, which may
					// leave out the ones around the hint: keep those, and report the wider count.
					return wide.value.truncated
						? { ...hinted, truncated: true, totalSpanCount: wide.value.totalSpanCount }
						: wide.value
				})
			const found = yield* queryEngine.cachedDirect(
				tenant,
				"spanHierarchy",
				payload,
				callerWindow === undefined ? probedRead : hintedRead(callerWindow),
				makeDirectRouteCachePolicy({
					ttlSeconds: traceCacheTtlSeconds(payload.endTime, nowMs),
					version: SPAN_HIERARCHY_CACHE_VERSION,
				}),
				Option.getOrUndefined(
					Option.map(Option.fromUndefinedOr(rowSchema), (rowSchema) =>
						Schema.Struct({
							rows: Schema.Array(rowSchema),
							truncated: Schema.Boolean,
							totalSpanCount: Schema.NullOr(Schema.Number),
						}),
					),
				),
				// Settled by the trace's own last span, not the caller's window; empty may be ingesting.
				// A capped or uncounted read holds only part of the trace, so its last span is unknown.
				(read) =>
					read.rows.length === 0
						? EMPTY_TRACE_TTL_SECONDS
						: traceCacheTtlSeconds(
								read.truncated || read.totalSpanCount === null
									? undefined
									: formatWarehouseDateTime(lastSpanEndMs(read.rows)),
								nowMs,
							),
			)
			return { ...found, totalSpanCount: found.totalSpanCount ?? undefined }
		})

	/** The overview's service-health section: golden signals per (service, environment). */
	const serviceHealthSnapshot = (tenant: TenantContext, payload: ServiceHealthSnapshotRequest) =>
		runQuery(Queries.serviceHealthSnapshot, tenant, payload)

	/** Trailing p95 per (service, namespace, environment), cached for an hour by its definition. */
	const serviceHealthBaseline = (tenant: TenantContext, payload: ServiceHealthBaselineRequest) =>
		runQuery(Queries.serviceHealthBaseline, tenant, payload)

	return {
		runQuery,
		runQueryFirst,
		serviceOperations,
		serviceOperationsSummary,
		serviceEndpoints,
		spanHierarchy,
		serviceHealthSnapshot,
		serviceHealthBaseline,
	} as const
}
