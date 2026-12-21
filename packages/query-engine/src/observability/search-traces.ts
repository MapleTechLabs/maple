import { Number as Num, Array as Arr, Effect, Option, Schema, String as Str, Struct, pipe } from "effect"
import { TraceId, SpanId } from "@maple/primitives"
import { WarehouseValidationError } from "@maple/domain/http/warehouse-errors"
import {
	WarehouseExecutor,
	type WarehouseExecutorError,
	type WarehouseExecutorApi,
} from "./WarehouseExecutor"
import type {
	AnySpanSearchFilter,
	SearchAttributeFilter,
	SearchTracesInput,
	SearchTracesOutput,
	SpanResult,
} from "./types"
import { toSpanResult } from "./row-mappers"
import { MAX_ANY_SPAN_FILTERS } from "../ch/queries/traces"
import { safeUInt } from "./sql-utils"
import { formatWarehouseDateTime, parseWarehouseDateTime } from "../datetime"

const MAX_LIMIT = 1000
const MAX_OFFSET = 1_000_000
const decodeTraceId = Schema.decodeUnknownOption(TraceId)
const decodeSpanId = Schema.decodeUnknownOption(SpanId)

/**
 * Search for spans matching the given criteria.
 *
 * When `spanName` or `spanLevel` is set (and `rootOnly` is not true), queries the
 * `span_search` pipe to find matching spans. Broad searches scan `traces`; a
 * concrete trace-id search seeks the trace's granules through `trace_index`. This avoids the unreliable EXISTS subquery in the
 * `list_traces` pipe and returns the **matched span** data instead of root
 * span summaries.
 *
 * When searching by root-level fields only (service, error, duration), falls
 * back to the `list_traces` pipe for fast MV-backed queries.
 *
 * Both paths route through `executor.query(pipe, ...)`, so the same code runs
 * unchanged against local chDB and the remote warehouse.
 */
export const searchTraces = Effect.fn("Observability.searchTraces")(function* (input: SearchTracesInput) {
	const executor = yield* WarehouseExecutor
	const limit = safeUInt(input.limit, 20, MAX_LIMIT)
	const offset = safeUInt(input.offset, 0, MAX_OFFSET)

	const rootMode = !(input.spanName || input.spanLevel) || input.rootOnly === true
	yield* Effect.annotateCurrentSpan("maple.query.search_mode", rootMode ? "root_level" : "span_level")
	if (input.service) yield* Effect.annotateCurrentSpan("maple.query.service", input.service)
	if (input.spanName) yield* Effect.annotateCurrentSpan("maple.query.span_name", input.spanName)

	const anySpanFilters = input.anySpanFilters ?? []
	const refused = anySpanRefusal(
		anySpanFilters,
		rootMode,
		Num.subtract(
			parseWarehouseDateTime(input.timeRange.endTime),
			parseWarehouseDateTime(input.timeRange.startTime),
		),
	)
	if (Option.isSome(refused)) {
		return yield* new WarehouseValidationError({ pipeName: "search_traces", message: refused.value })
	}
	yield* Effect.annotateCurrentSpan("maple.query.any_span_filters", anySpanFilters.length)

	if (!rootMode && input.traceId === undefined)
		return yield* newestFirstSpanSearch(executor, input, limit, offset)

	const page = rootMode
		? yield* rootLevelSearch(executor, input, limit, offset)
		: yield* spanLevelSearch(executor, input, limit, offset)
	const hasMore = page.rawCount === limit

	return {
		timeRange: input.timeRange,
		spans: page.spans,
		pagination: {
			offset,
			limit,
			hasMore,
			...(hasMore ? { nextOffset: Num.sum(offset, page.rawCount) } : undefined),
		},
	} satisfies SearchTracesOutput
})

/** The widest window an any-span search reads: a predicate's trace set grows with the window. */
export const MAX_ANY_SPAN_WINDOW_HOURS = 24

const withMode = (filter: SearchAttributeFilter) => ({ ...filter, mode: filter.mode ?? "equals" })

/** Why the any-span predicates cannot run, if they cannot. */
const anySpanRefusal = (
	filters: ReadonlyArray<AnySpanSearchFilter>,
	rootMode: boolean,
	windowMs: number,
): Option.Option<string> => {
	if (filters.length === 0) return Option.none()
	if (windowMs > Num.multiply(MAX_ANY_SPAN_WINDOW_HOURS, 3_600_000)) {
		return Option.some(
			`Any-span filters search at most ${MAX_ANY_SPAN_WINDOW_HOURS} hours at a time. Narrow the time range.`,
		)
	}
	if (!rootMode) {
		return Option.some(
			"Any-span filters apply to root-level trace search. Drop spanName and spanLevel, or set rootOnly, to use them.",
		)
	}
	if (filters.length > MAX_ANY_SPAN_FILTERS) {
		return Option.some(
			`At most ${MAX_ANY_SPAN_FILTERS} any-span filters per search; got ${filters.length}.`,
		)
	}
	// An empty value also matches every span that lacks the key: nearly every trace, and no index.
	return Option.map(
		Arr.findFirst(filters, (filter) => {
			const mode = filter.mode ?? "equals"
			return mode === "in"
				? Arr.some(filter.values ?? [""], (value) => value === "")
				: mode !== "exists" && (filter.value ?? "") === ""
		}),
		(filter) =>
			`Any-span filter "${filter.key}" needs a non-empty value. To match traces without the attribute, negate an exists filter.`,
	)
}

const RECENT_SLICE_MS = 3_600_000
const NO_RAW_SPANS: ReadonlyArray<RawSpanSearchRow> = []

type RawSpanSearchRow = {
	readonly traceId: string
	readonly spanId: string
	readonly spanName: string
	readonly serviceName: string
	readonly durationMs: number
	readonly statusCode: string
	readonly statusMessage?: string | undefined
	readonly spanAttributes?: Record<string, string> | undefined
	readonly resourceAttributes?: Record<string, string> | undefined
	readonly timestamp: string
}

const decodeSpanRows = (rows: ReadonlyArray<RawSpanSearchRow>): ReadonlyArray<SpanResult> =>
	pipe(
		rows,
		Arr.map((row) =>
			Option.map(decodeTraceId(Str.trim(row.traceId)), (traceId): SpanResult => ({
				traceId,
				spanId: Option.getOrNull(decodeSpanId(Str.trim(row.spanId))),
				spanName: row.spanName,
				serviceName: row.serviceName,
				durationMs: row.durationMs,
				statusCode: row.statusCode,
				statusMessage: row.statusMessage ?? "",
				attributes: row.spanAttributes ?? {},
				resourceAttributes: row.resourceAttributes ?? {},
				timestamp: row.timestamp,
			})),
		),
		Arr.getSomes,
	)

/**
 * A span-name search over the newest hour first, then the rest only if that hour is short: same
 * page, newest first. When the older part does not finish, `coveredFrom` says what was read.
 */
const newestFirstSpanSearch = Effect.fnUntraced(function* (
	executor: WarehouseExecutorApi,
	input: SearchTracesInput,
	limit: number,
	offset: number,
) {
	const startMs = parseWarehouseDateTime(input.timeRange.startTime)
	const endMs = parseWarehouseDateTime(input.timeRange.endTime)
	const result = (
		spans: ReadonlyArray<SpanResult>,
		rawPageCount: number,
		coveredFrom?: string,
	): SearchTracesOutput => {
		const hasMore = rawPageCount === limit
		return {
			timeRange: input.timeRange,
			spans,
			pagination: {
				offset,
				limit,
				hasMore,
				...(hasMore ? { nextOffset: Num.sum(offset, rawPageCount) } : undefined),
			},
			...Option.match(Option.fromUndefinedOr(coveredFrom), {
				onNone: () => undefined,
				onSome: (coveredFrom) => ({ coveredFrom }),
			}),
		}
	}
	if (Num.subtract(endMs, startMs) <= RECENT_SLICE_MS || offset >= limit) {
		const page = yield* spanLevelSearch(executor, input, limit, offset)
		return result(page.spans, page.rawCount)
	}

	const want = Num.sum(limit, offset)
	const splitAt = formatWarehouseDateTime(Num.subtract(endMs, RECENT_SLICE_MS))
	const recent = yield* spanLevelSearchRaw(
		executor,
		{ ...input, timeRange: { startTime: splitAt, endTime: input.timeRange.endTime } },
		want,
		0,
	)
	yield* Effect.annotateCurrentSpan("maple.query.recent_slice_rows", recent.length)
	if (recent.length >= want) {
		const pageRows = recent.slice(offset, want)
		return result(decodeSpanRows(pageRows), pageRows.length)
	}

	// Both bounds are inclusive. Every recent span could sit exactly at the split,
	// so allow a full page before deduplicating the overlap.
	const older = yield* spanLevelSearchRaw(
		executor,
		{ ...input, timeRange: { startTime: input.timeRange.startTime, endTime: splitAt } },
		want,
		0,
	).pipe(
		Effect.map((rows) => ({ rows, cutOff: false })),
		Effect.catchTags({
			"@maple/http/errors/WarehouseQuotaExceededError": () =>
				Effect.succeed({ rows: NO_RAW_SPANS, cutOff: true }),
			// The executor's own client timeout; a real SQL error already failed the newest hour.
			"@maple/http/errors/WarehouseQueryError": () =>
				Effect.succeed({ rows: NO_RAW_SPANS, cutOff: true }),
		}),
	)
	yield* Effect.annotateCurrentSpan("maple.query.older_slice_cut_off", older.cutOff)
	const rowKey = (row: RawSpanSearchRow) =>
		Str.trim(row.traceId) !== "" && Str.trim(row.spanId) !== ""
			? `${row.traceId}:${row.spanId}`
			: `${row.traceId}:${row.spanId}:${row.timestamp}:${row.serviceName}:${row.spanName}:${row.durationMs}`
	const seen = new Set(Arr.map(recent, rowKey))
	const merged = [...recent, ...Arr.filter(older.rows, (row) => !seen.has(rowKey(row)))]
	const pageRows = merged.slice(offset, want)
	return result(decodeSpanRows(pageRows), pageRows.length, older.cutOff ? splitAt : undefined)
})

/** `resource_attribute_filters`: the single equality filter, then the list. */
const resourceFilterParams = (input: SearchTracesInput) => {
	const filters = [
		...(input.resourceAttributeFilter === undefined ? [] : [input.resourceAttributeFilter]),
		...(input.resourceAttributeFilters ?? []),
	]
	return filters.length > 0 ? { resource_attribute_filters: Arr.map(filters, withMode) } : undefined
}

/** The any-span predicates of one scope under their pipe param, without the scope. */
const anySpanParams = (
	filters: ReadonlyArray<AnySpanSearchFilter>,
	scope: AnySpanSearchFilter["scope"],
	param: "any_span_attribute_filters" | "any_span_resource_filters",
) => {
	const scoped = Arr.filter(filters, (filter) => filter.scope === scope)
	return scoped.length > 0
		? { [param]: Arr.map(scoped, (filter) => withMode(Struct.omit(filter, ["scope"]))) }
		: undefined
}

/**
 * Span-level filtering via the `span_search` pipe. Returns matched span data,
 * not root span summaries. The pipe applies span name exact/contains, service,
 * error, duration bounds, http method, trace id, and arbitrary attribute
 * filters; trace-id searches compile to the TraceId-sorted detail table.
 */
const spanLevelSearchRaw = (
	executor: WarehouseExecutorApi,
	input: SearchTracesInput,
	limit: number,
	offset: number,
): Effect.Effect<ReadonlyArray<RawSpanSearchRow>, WarehouseExecutorError> => {
	const params: Record<string, unknown> = {
		start_time: input.timeRange.startTime,
		end_time: input.timeRange.endTime,
		limit,
		offset,
		...(input.service && { service: input.service }),
		...(input.spanName && { span_name: input.spanName }),
		...(input.spanNameMatchMode === "contains" && { span_name_match_mode: "contains" }),
		...((input.environment?.length ?? 0) > 0 && { deployment_env: input.environment }),
		...Option.match(Option.fromUndefinedOr(input.hasError), {
			onNone: () => undefined,
			onSome: (hasError) => ({ has_error: hasError }),
		}),
		...(input.minDurationMs != null && { min_duration_ms: input.minDurationMs }),
		...(input.maxDurationMs != null && { max_duration_ms: input.maxDurationMs }),
		...(input.httpMethod && { http_method: input.httpMethod }),
		...(input.traceId && { trace_id: input.traceId }),
		...(input.attributeFilters !== undefined &&
			input.attributeFilters.length > 0 && {
				attribute_filters: Arr.map(input.attributeFilters, withMode),
			}),
		...resourceFilterParams(input),
	} satisfies Record<string, unknown>

	return Effect.map(executor.query("span_search", params, { profile: "list" }), (result) => result.data)
}

const spanLevelSearch = (
	executor: WarehouseExecutorApi,
	input: SearchTracesInput,
	limit: number,
	offset: number,
): Effect.Effect<
	{ readonly spans: ReadonlyArray<SpanResult>; readonly rawCount: number },
	WarehouseExecutorError
> =>
	Effect.map(spanLevelSearchRaw(executor, input, limit, offset), (rows) => ({
		spans: decodeSpanRows(rows),
		rawCount: rows.length,
	}))

/**
 * Root-level search using the `list_traces` pipe.
 * Fast (MV-backed) but limited to root span filtering.
 */
const rootLevelSearch = (
	executor: WarehouseExecutorApi,
	input: SearchTracesInput,
	limit: number,
	offset: number,
): Effect.Effect<
	{ readonly spans: ReadonlyArray<SpanResult>; readonly rawCount: number },
	WarehouseExecutorError
> => {
	const optionalParams: Record<string, unknown> = {
		...(input.service && { service: input.service }),
		...(input.spanName && { span_name: input.spanName }),
		...(input.spanNameMatchMode === "contains" && { span_name_match_mode: "contains" }),
		...((input.environment?.length ?? 0) > 0 && { deployment_env: input.environment }),
		...Option.match(Option.fromUndefinedOr(input.hasError), {
			onNone: () => undefined,
			onSome: (hasError) => ({ has_error: hasError }),
		}),
		...(input.minDurationMs != null && { min_duration_ms: input.minDurationMs }),
		...(input.maxDurationMs != null && { max_duration_ms: input.maxDurationMs }),
		...(input.httpMethod && { http_method: input.httpMethod }),
		...(input.traceId && { trace_id: input.traceId }),
		...(input.attributeFilters !== undefined &&
			input.attributeFilters.length > 0 && {
				attribute_filters: Arr.map(input.attributeFilters, withMode),
			}),
		...resourceFilterParams(input),
		...anySpanParams(input.anySpanFilters ?? [], "span", "any_span_attribute_filters"),
		...anySpanParams(input.anySpanFilters ?? [], "resource", "any_span_resource_filters"),
	} satisfies Record<string, unknown>

	const params = {
		start_time: input.timeRange.startTime,
		end_time: input.timeRange.endTime,
		limit,
		offset,
		...optionalParams,
	}

	return Effect.map(executor.query("list_traces", params, { profile: "list" }), (result) => ({
		spans: pipe(result.data, Arr.map(toSpanResult), Arr.getSomes),
		rawCount: result.data.length,
	}))
}
