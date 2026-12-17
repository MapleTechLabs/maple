import { Array as Arr, Effect, Number as Num, Option, Schema } from "effect"
import { QueryEngineService } from "@maple/backend/services/warehouse/QueryEngineService"
import {
	describeQuerySpecDecodeError,
	MAX_TRACES_LIST_OFFSET,
	QueryEngineExecuteRequest,
	QuerySpec,
} from "@maple/domain/query-engine"
import {
	TRACE_WINDOW_PAD_HOURS,
	traceIndexMeasures,
	type TraceIndexMeasure,
} from "@maple/query-engine/observability"
import { TraceGenAiSummary } from "@maple/domain/mcp-outputs"
import { McpInvalidInputError, McpQueryBudgetError } from "../tools/types"
import { CurrentMcpTenant } from "../tenant"
import { warehouseReadToMcpHandlers } from "./map-warehouse-error"
import { withTenantExecutor } from "./query-warehouse"

// What the trace index knows about a trace without reading its spans: how many it stores and
// whether its root is one of them, read only as far as `TRACE_SIZE_REACH` around the search.
// Rows written before the index measured this carry neither.

const PAD = `${TRACE_WINDOW_PAD_HOURS} hour${TRACE_WINDOW_PAD_HOURS === 1 ? "" : "s"}`
/** How far the index is read: a span count or root state is a fact of this reach, not of the whole trace. */
export const TRACE_SIZE_REACH = `within ${PAD} of the searched window`

/** The trace index is read a day at a time: the query engine refuses a longer window. */
export const TRACE_SIZE_MAX_HOURS = 24

export const TRACE_ROOTS = ["missing", "any"] as const
export type TraceRoot = (typeof TRACE_ROOTS)[number]

export const TRACE_SORTS = ["start_time", "span_count"] as const
export type TraceSort = (typeof TRACE_SORTS)[number]

interface Window {
	readonly startTime: string
	readonly endTime: string
}

type Sizes = Readonly<Record<string, TraceIndexMeasure>>
const NO_SIZES: Sizes = {}

/**
 * Span count and root state of a page of trace rows, by trace id. Best effort: a store with no
 * index, or a role that may not read it, answers nothing and the rows then carry no count.
 */
export const traceSizes = Effect.fn("McpTool.traceSizes")(function* (
	traceIds: ReadonlyArray<string>,
	window: Window,
) {
	return yield* withTenantExecutor(traceIndexMeasures({ traceIds, timeRange: window })).pipe(
		Effect.tapError((error) => Effect.annotateCurrentSpan("maple.ai.trace_sizes_error", error._tag)),
		Effect.orElseSucceed(() => NO_SIZES),
	)
})

/** The row with the span count the index holds in reach, and `rootless` when no root is among them; as it was when unknown. */
export const withTraceSize = <Row extends { readonly traceId: string }>(row: Row, sizes: Sizes) =>
	Option.match(Option.fromUndefinedOr(sizes[row.traceId]), {
		onNone: () => row,
		onSome: (size) => ({
			...row,
			spanCount: size.spanCount,
			...(size.rootless ? { rootless: true } : undefined),
		}),
	})

/** The parameters that make a search a size search: answered by the trace index, not the root spans. */
export interface TraceSizeParams {
	readonly min_span_count?: number | undefined
	readonly max_span_count?: number | undefined
	readonly root?: TraceRoot | undefined
	readonly sort?: TraceSort | undefined
}

export const isSizeSearch = (params: TraceSizeParams): boolean =>
	params.min_span_count !== undefined ||
	params.max_span_count !== undefined ||
	params.root !== undefined ||
	params.sort === "span_count"

/**
 * Whether the search leaves out the traces the index holds no measures for (rows written before
 * it measured). Every size search does but `root=any` alone, newest first, which lists them.
 */
export const skipsUnmeasured = (params: TraceSizeParams): boolean =>
	params.min_span_count !== undefined ||
	params.max_span_count !== undefined ||
	params.root === "missing" ||
	params.sort === "span_count"

/** Said with an empty result of such a search: nothing found is not the same as nothing there. */
export const UNMEASURED_EMPTY = {
	message:
		"No traces found matching the filters among the traces the trace index holds a span count and root state for in this window.",
	hint: "Traces indexed before the span count and root measures existed cannot be assessed by min_span_count, max_span_count, root=missing or sort=span_count and are left out. Widening the window does not add measures to them; without those parameters they are listed, with no `spanCount`.",
} as const

const isCount = (value: number | undefined) => value === undefined || (Number.isInteger(value) && value >= 0)

const SIZE_PAGE_LIMIT = `A span count or root search pages ${MAX_TRACES_LIST_OFFSET} rows deep at most. Narrow start_time/end_time or raise min_span_count instead of paging further.`
/** Under a full page with no next page to offer: the rest lies past the deepest offset. */
export const SIZE_PAGE_END_NOTICE = `More traces match than the pages reach. ${SIZE_PAGE_LIMIT}`

/**
 * Why a size search cannot run as asked, if it cannot. `others` are the filters the caller set
 * that describe a span: the index holds no span, so they would be dropped without a word.
 */
export const sizeSearchRefusal = (
	params: TraceSizeParams & { readonly offset: number },
	others: ReadonlyArray<string>,
): Option.Option<{ readonly message: string; readonly parameter: string }> => {
	if (!isCount(params.min_span_count))
		return Option.some({
			message: "`min_span_count` is a whole number of spans, 0 or more.",
			parameter: "min_span_count",
		})
	if (!isCount(params.max_span_count))
		return Option.some({
			message: "`max_span_count` is a whole number of spans, 0 or more.",
			parameter: "max_span_count",
		})
	if (
		params.min_span_count !== undefined &&
		params.max_span_count !== undefined &&
		params.min_span_count > params.max_span_count
	)
		return Option.some({
			message: `min_span_count=${params.min_span_count} is above max_span_count=${params.max_span_count}: no trace matches.`,
			parameter: "min_span_count",
		})
	if (others.length > 0)
		return Option.some({
			message:
				"min_span_count, max_span_count, root and sort=span_count are answered from the trace index, which holds no span to filter on: only `service` and the time window combine with them. " +
				`Drop ${Arr.join(others, ", ")}, or drop the span count and root parameters and read \`spanCount\` on the rows instead.`,
			parameter: others[0] ?? "root",
		})
	if (params.offset > MAX_TRACES_LIST_OFFSET)
		return Option.some({ message: SIZE_PAGE_LIMIT, parameter: "offset" })
	return Option.none()
}

const SizedTraceRow = Schema.Struct({
	traceId: Schema.String,
	startTime: Schema.String,
	durationMs: Schema.Number,
	spanCount: Schema.Number,
	services: Schema.Array(Schema.String),
	rootSpanName: Schema.String,
	hasError: Schema.Boolean,
	rootless: Schema.Boolean,
	// The list read adds it for a trace with GenAI spans.
	genAi: Schema.optionalKey(TraceGenAiSummary),
})
const decodeSizedRow = Schema.decodeUnknownOption(SizedTraceRow)
const decodeQuerySpec = Schema.decodeUnknownEffect(QuerySpec)

export interface TraceSizeSearch extends TraceSizeParams {
	readonly window: Window
	readonly service: string | undefined
	readonly limit: number
	readonly offset: number
}

/**
 * One page of traces by span count or root state: the query engine's list of whole traces, which
 * pages over the trace index. A trace with no root stored in reach comes back as its earliest span
 * there. A full page whose next offset would be refused has more and names no next offset.
 */
export const traceSizeSearch = Effect.fn("McpTool.traceSizeSearch")(function* (search: TraceSizeSearch) {
	const bySpanCount = search.sort === "span_count"
	// The spec's optional fields take `undefined`, so an unset parameter is passed as it is.
	const rawSpec = {
		kind: "list",
		source: "traces",
		groupByTrace: true,
		filters: { serviceName: search.service },
		limit: search.limit,
		offset: search.offset,
		sortBy: bySpanCount ? "spanCount" : undefined,
		sortDir: bySpanCount ? "desc" : undefined,
		root: search.root,
		minSpanCount: search.min_span_count,
		maxSpanCount: search.max_span_count,
	}
	const query = yield* decodeQuerySpec(rawSpec).pipe(
		Effect.mapError(
			(error) =>
				new McpInvalidInputError({ message: describeQuerySpecDecodeError(rawSpec, error.message) }),
		),
	)
	const tenant = yield* CurrentMcpTenant
	const engine = yield* QueryEngineService
	const response = yield* engine
		.execute(tenant, new QueryEngineExecuteRequest({ ...search.window, query }))
		.pipe(
			Effect.catchTags({
				"@maple/http/errors/QueryEngineValidationError": (error) =>
					Effect.fail(
						new McpInvalidInputError({
							message:
								error.details.length > 0
									? `${error.message}\n${Arr.join(error.details, "\n")}`
									: error.message,
						}),
					),
				"@maple/http/errors/QueryEngineTimeoutError": () =>
					Effect.fail(
						new McpQueryBudgetError({
							message:
								"The search ran past its time limit. Narrow start_time/end_time, set `service`, or raise min_span_count.",
							pipeName: "search_traces",
							setting: "max_execution_time",
						}),
					),
				...warehouseReadToMcpHandlers("search_traces"),
			}),
		)
	const rows =
		response.result.kind === "list"
			? Arr.getSomes(Arr.map(response.result.data, (row) => decodeSizedRow(row)))
			: []
	const hasMore = rows.length === search.limit
	const nextOffset = Num.sum(search.offset, rows.length)
	return {
		rows,
		hasMore,
		...(hasMore && nextOffset <= MAX_TRACES_LIST_OFFSET ? { nextOffset } : undefined),
	}
})
