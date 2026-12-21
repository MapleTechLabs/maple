import { McpInvalidInputError, McpQueryBudgetError, type McpToolRegistrar } from "./types"
import { warehouseToMcpHandlers } from "../lib/map-warehouse-error"
import { withTenantExecutor } from "../lib/query-warehouse"
import { CurrentMcpTenant } from "../tenant"
import { MCP_SEARCH_MAX_HOURS } from "../lib/time"
import { formatDurationFromMs, formatNumber, toSecondTimestamp, truncate } from "../lib/format"
import * as P from "../lib/params"
import { doc } from "../lib/tool-doc"
import { genAiCell, rowsExtent, traceGenAi, withTraceGenAi } from "../lib/trace-genai"
import { Number as Num, Effect, Option, Schema, Array as Arr } from "effect"
import {
	MAX_ANY_SPAN_FILTERS,
	MAX_ANY_SPAN_WINDOW_HOURS,
	TRACE_WINDOW_PAD_HOURS,
	searchTraces,
} from "@maple/query-engine/observability"
import { formatWarehouseDateTime, parseWarehouseDateTime } from "@maple/query-engine"
import { knownAttributeKeys } from "../lib/attribute-scope"
import { emptyResultHints } from "../lib/empty-result-hints"
import {
	AttributeFilterParam,
	MAX_ATTRIBUTE_FILTERS,
	type EngineAttributeFilter,
} from "../lib/attribute-filters"
import { MAX_TRACE_SEARCH_OFFSET, TRACE_PAGE_LIMIT_NOTICE, traceSearchArgs } from "./trace-search-args"
import {
	isSizeSearch,
	SIZE_PAGE_END_NOTICE,
	sizeSearchRefusal,
	skipsUnmeasured,
	TRACE_ROOTS,
	TRACE_SIZE_MAX_HOURS,
	TRACE_SIZE_REACH,
	TRACE_SORTS,
	UNMEASURED_EMPTY,
	traceSizes,
	traceSizeSearch,
	withTraceSize,
} from "../lib/trace-size"
import {
	anySpanFilterRefusal,
	describeFilter,
	echoedFilter,
	filtersOn,
	scopedTraceFilters,
	spanFieldFilter,
	spanKindParam,
	SPAN_KINDS,
	statusCodeParam,
	STATUS_CODES,
} from "../lib/trace-filters"

const hintOf = (startTime: string | undefined) =>
	Option.getOrUndefined(Option.map(Option.fromUndefinedOr(startTime), toSecondTimestamp))
const startCell = (startTime: string | undefined) => hintOf(startTime) ?? ""

export const ROOTLESS_MARK = "(no root)"
const ROOTLESS_ROWS = {
	index: "the earliest span stored there",
	entry: "the entry span that matched (a Server or Consumer span), which may start after an earlier span of the trace",
} as const
/**
 * Under a table with a marked row. The index is read only so far around the search, and which
 * span a marked row shows depends on the search: the index's earliest, or the matching entry span.
 */
export const rootlessNotice = (rows: keyof typeof ROOTLESS_ROWS) =>
	`Rows marked ${ROOTLESS_MARK} are traces the trace index holds no root span for ${TRACE_SIZE_REACH}: the root was never received, or the trace reaches further out, where its root and the rest of its span count are not read. Such a row shows ${ROOTLESS_ROWS[rows]}. inspect_trace shows the trace's spans and marks each one whose parent is not stored as an orphan.`

const SPAN_FILTER_PARAMS = [
	"environment",
	"environments",
	"has_error",
	"min_duration_ms",
	"max_duration_ms",
	"span_kind",
	"status_code",
	"status_message",
	"http_method",
	"span_name",
	"span_name_match",
	"trace_id",
	"attribute_key",
	"attribute_value",
	"attribute_filters",
	"any_span_filters",
	"span_level",
	"root_only",
] as const

const SPAN_NAME_MATCHES = ["exact", "contains"] as const
type SpanNameMatch = (typeof SPAN_NAME_MATCHES)[number]

const ANY_SPAN_BUDGET_GUIDANCE =
	"The search ran past its limits: each any_span_filters condition reads the spans of every service in the window, so `service` does not make it cheaper. " +
	"Narrow start_time/end_time, drop a condition, or add an attribute condition with an exact value that few spans carry: kind, status and negated conditions are then matched among its traces only."

const WINDOW = P.timeWindow({ defaultHours: 6, maxHours: MCP_SEARCH_MAX_HOURS })
// An any-span condition reads every span in the window, so those searches get a shorter one.
const ANY_SPAN_WINDOW = P.timeWindow({ defaultHours: 6, maxHours: MAX_ANY_SPAN_WINDOW_HOURS })
// A span count or root search pages over the trace index, which is read a day at a time.
const SIZE_WINDOW = P.timeWindow({ defaultHours: 6, maxHours: TRACE_SIZE_MAX_HOURS })
const PAD_HOURS = `${TRACE_WINDOW_PAD_HOURS} hour${TRACE_WINDOW_PAD_HOURS === 1 ? "" : "s"}`
/** The spans an any-span condition can see, as the parameter and each result say it. */
const ANY_SPAN_REACH = `Only spans that start within ${PAD_HOURS} of the window are read: a span of the trace further out neither matches a condition nor fails a negated one.`

const FILTER_ENTRY =
	"{key, value}; `mode` is equals (the default), contains, has (the attribute holds a JSON array and `value` is one of its elements), exists (no value), gt, gte, lt, lte (a numeric value), or in (with `values`, an array of strings); `negated: true` inverts it; `scope` is span or resource, resolved from the known keys when omitted"

/** A trace's root span name, marked when the span named is not its root. */
const rootSpanCell = (trace: { readonly rootSpanName: string; readonly rootless?: boolean | undefined }) =>
	trace.rootless === true
		? `${truncate(trace.rootSpanName, 30)} ${ROOTLESS_MARK}`
		: truncate(trace.rootSpanName, 30)

/** Blank, not 0, for a trace the index holds no count for. */
const spanCountCell = (spanCount: number | undefined) =>
	Option.match(Option.fromUndefinedOr(spanCount), { onNone: () => "", onSome: formatNumber })

/** "at least 100, at most 9,000"; nothing when neither bound is set. */
const spanCountScope = (min: number | undefined, max: number | undefined) => {
	const bounds = Arr.getSomes([
		Option.map(Option.fromUndefinedOr(min), (count) => `at least ${formatNumber(count)}`),
		Option.map(Option.fromUndefinedOr(max), (count) => `at most ${formatNumber(count)}`),
	])
	return bounds.length === 0 ? undefined : Arr.join(bounds, ", ")
}

const ROOT_SCOPES = {
	missing: `none stored ${TRACE_SIZE_REACH}`,
	any: `stored or not, ${TRACE_SIZE_REACH}`,
} as const

/** The echoed filters as the size parameters they came from: which kind of search answered. */
const sizeParamsOf = (filters: {
	readonly minSpanCount?: number | undefined
	readonly maxSpanCount?: number | undefined
	readonly root?: (typeof TRACE_ROOTS)[number] | undefined
	readonly sort?: (typeof TRACE_SORTS)[number] | undefined
}) => ({
	min_span_count: filters.minSpanCount,
	max_span_count: filters.maxSpanCount,
	root: filters.root,
	sort: filters.sort,
})

/** The filters a caller set that describe one span, by parameter name: a size search has none to apply them to. */
const spanFiltersSet = (params: { readonly [name: string]: unknown }): ReadonlyArray<string> =>
	Arr.filter(SPAN_FILTER_PARAMS, (name) => {
		const value = params[name]
		return value !== undefined && value !== "" && !(Array.isArray(value) && value.length === 0)
	})

export function registerSearchTracesTool(server: McpToolRegistrar) {
	server.define({
		name: "search_traces",
		title: "Search Traces",
		description: `Find traces, newest first, by service, duration, error status, span kind, status, HTTP method, span name, or attributes. By default one row per trace comes back and every filter but \`any_span_filters\` applies to the trace's entry span (its root, or a Server or Consumer span): service, environment, duration, has_error, span_kind, status_code, status_message, http_method, attribute_key and attribute_filters. \`any_span_filters\` matches on any span of the trace, each condition on its own, so two conditions may hold on different spans. With \`span_name\` or \`span_level=true\`, unless \`root_only=true\`, every span is searched, each row is a matching span, and those filters apply to that span; \`any_span_filters\` is not available there. Each row has the full trace id and start time, and its span id except in a search by a size parameter, whose rows name no span (inspect_trace lists the trace's spans); pass the start as inspect_trace \`timestamp\`. There is no free-text search: log text is search_logs. Each trace row has \`spanCount\`, and \`rootless: true\` when no root span is among them: what the trace index holds for the trace ${TRACE_SIZE_REACH}, not the whole trace, so a trace that reaches further out can read short or without its root, and a trace the index holds no count for has neither, except in a search by a size parameter, whose rows are counted from the spans read in that reach. \`min_span_count\`, \`max_span_count\`, \`root\` and \`sort=span_count\` search by those: they cover at most ${TRACE_SIZE_MAX_HOURS} hours and combine with \`service\` only. A span count bound, \`root=missing\` and \`sort=span_count\` judge only the traces the index holds measures for: a trace indexed before the measures existed cannot be assessed and is left out, and widening the window does not add measures to it, so an empty result means none found among the measured traces. A rootless row of such a search describes the earliest span stored in that reach; in any other search it is the matching entry span, which may start after an earlier span of the trace. A trace row whose trace holds GenAI spans also has \`genAi\`: the models it ran on, its model calls, input, output and total tokens, and its cost in USD as the instrumentation priced the calls (0 when none reported one); a trace with no GenAI span has no \`genAi\`. For the slowest traces ranked by duration with percentiles, use find_slow_traces. explore_attributes lists attribute keys and values.`,
		parameters: Schema.Struct({
			...WINDOW.fields,
			service: P.service(
				"Only this service (exact `service.name`), matched on the entry span, or on every span in span-level searches",
			),
			environment: P.environment(),
			environments: P.optionalList(
				"Match any of these deployment environments. Use instead of environment.",
			),
			has_error: P.optionalFlag(
				"true: only spans with status Error. false: only spans without it. Omit for both",
			),
			min_duration_ms: P.optionalNumber("Minimum duration in milliseconds"),
			max_duration_ms: P.optionalNumber("Maximum duration in milliseconds"),
			span_kind: spanKindParam(
				`Only spans of this kind: ${Arr.join(SPAN_KINDS, ", ")}. On the entry span, or the matched span in span-level searches`,
			),
			status_code: statusCodeParam(
				`Only spans with this status code: ${Arr.join(STATUS_CODES, ", ")}. has_error=true is status_code=error`,
			),
			status_message: P.optionalText(
				"Only spans whose status message contains this text (case-insensitive)",
			),
			http_method: P.optionalText("Only spans with this HTTP method"),
			span_name: P.optionalText(
				"Span name. Matched exactly first (fast, index-backed); when nothing has that exact name it is matched as a case-insensitive substring. Switches the search to span level; set `service` too, or a substring across every service can run out of time",
			),
			span_name_match: P.optionalOneOf(
				SPAN_NAME_MATCHES,
				"How `span_name` matches: 'exact' or 'contains' (case-insensitive substring). Default: exact, then contains when nothing matches exactly",
			),
			trace_id: P.optionalText("Only this trace"),
			attribute_key: P.optionalText(
				"Span attribute to filter on (e.g. user.id). Alone, requires the attribute to exist. With a value, a resource attribute (k8s.pod.name) also works",
			),
			attribute_value: P.optionalText("Exact value for `attribute_key`"),
			attribute_filters: P.optionalJson(
				Schema.Array(AttributeFilterParam),
				`More attribute conditions on the same span as the other filters (the entry span, or the matched span in span-level searches), AND-ed: a JSON array of up to ${MAX_ATTRIBUTE_FILTERS} ${FILTER_ENTRY}. ` +
					'Example: [{"key":"feature.flags","mode":"has","value":"new-checkout"},{"key":"http.response.status_code","mode":"gte","value":"500"}]',
			),
			any_span_filters: P.optionalJson(
				Schema.Array(AttributeFilterParam),
				`Conditions any span of the trace may satisfy, AND-ed, each on its own span: a JSON array of up to ${MAX_ANY_SPAN_FILTERS} entries shaped like those of attribute_filters. A negated one keeps the traces where no span matches. Keys may also be span.kind, status.code and status.message. Only for entry-span searches. Kind, status and negated conditions are cheapest next to an exact-value attribute condition, which narrows them. Each condition reads every span in the window, so these searches cover at most ${MAX_ANY_SPAN_WINDOW_HOURS} hours: a wider window is narrowed to the ${MAX_ANY_SPAN_WINDOW_HOURS} hours before end_time. ${ANY_SPAN_REACH} ` +
					'Example: [{"key":"db.system","value":"postgresql"},{"key":"status.code","value":"error"}]',
			),
			span_level: P.optionalFlag(
				"Return matching spans, including children, even without a span_name. Incompatible with any_span_filters.",
			),
			root_only: P.optionalFlag(
				"Match entry spans only, overriding span_name’s default scope and span_level",
			),
			min_span_count: P.optionalNumber(
				`Only traces with at least this many spans stored ${TRACE_SIZE_REACH}. Read from the trace index: at most ${TRACE_SIZE_MAX_HOURS} hours, and only \`service\` combines with it`,
			),
			max_span_count: P.optionalNumber(
				`Only traces with at most this many spans stored ${TRACE_SIZE_REACH}. Same limits as \`min_span_count\``,
			),
			root: P.optionalOneOf(
				TRACE_ROOTS,
				`\`missing\`: only traces with no root span stored ${TRACE_SIZE_REACH} (never received, or further out than that), each shown as its earliest span stored there. \`any\`: those and the traces with a root. Default: traces with a stored root. Same limits as \`min_span_count\`; \`service\` then matches any span of the trace`,
			),
			sort: P.optionalOneOf(
				TRACE_SORTS,
				"`start_time` (the default): newest first. `span_count`: the traces with the most spans first. Same limits as `min_span_count`",
			),
			offset: P.offset({ max: MAX_TRACE_SEARCH_OFFSET }),
			limit: P.limit({ default: 20, max: 200, noun: "traces" }),
		}),
		aliases: P.SERVICE_ALIASES,
		untrustedOutput: true,
		hints: { readOnly: true },
		permission: "telemetry:read",
		phrases: ["Searching traces", "Looking through traces"],
		handler: Effect.fn("McpTool.searchTraces")(function* (params) {
			const anySpanSearch = (params.any_span_filters ?? []).length > 0
			const sized = isSizeSearch(params)
			const { st, et } = yield* (
				anySpanSearch ? ANY_SPAN_WINDOW : sized ? SIZE_WINDOW : WINDOW
			).resolve(params, "search_traces")

			const tenant = yield* CurrentMcpTenant
			yield* Effect.annotateCurrentSpan({
				orgId: tenant.orgId,
				"maple.ai.service": params.service ?? "all",
				"maple.ai.has_error": params.has_error === undefined ? "any" : params.has_error,
				"maple.ai.limit": params.limit,
				"maple.ai.offset": params.offset,
			})

			if (params.attribute_value !== undefined && params.attribute_key === undefined) {
				return yield* new McpInvalidInputError({
					message:
						"`attribute_value` requires `attribute_key`. Use explore_attributes to discover available keys.",
					parameter: "attribute_value",
					example: 'attribute_key="user.id" attribute_value="abc123"',
				})
			}

			const environments = (params.environments?.length ?? 0) > 0 ? params.environments : undefined
			if (environments !== undefined && params.environment !== undefined)
				return yield* new McpInvalidInputError({
					message: "Pass either environment or environments, not both.",
					parameter: "environments",
				})
			const environment = environments ?? params.environment
			const rootOnly = params.root_only ?? false
			const spanLevel = (params.span_name !== undefined || params.span_level === true) && !rootOnly
			const window = { startTime: st, endTime: et }

			if (sized) {
				const refusal = sizeSearchRefusal(params, spanFiltersSet(params))
				if (Option.isSome(refusal)) {
					return yield* new McpInvalidInputError({
						message: refusal.value.message,
						parameter: refusal.value.parameter,
						example: 'min_span_count=500 sort="span_count" service="checkout"',
					})
				}
				yield* Effect.annotateCurrentSpan({
					"maple.ai.search_mode": "trace_size",
					"maple.ai.root": params.root ?? "stored",
				})
				const page = yield* traceSizeSearch({
					window,
					service: params.service,
					min_span_count: params.min_span_count,
					max_span_count: params.max_span_count,
					root: params.root,
					sort: params.sort,
					limit: params.limit,
					offset: params.offset,
				})
				yield* Effect.annotateCurrentSpan("result.rowCount", page.rows.length)
				const sizedHints =
					page.rows.length === 0 && params.offset === 0
						? yield* emptyResultHints(
								{ service: params.service, environments: undefined, attributeKey: undefined },
								window,
							)
						: []
				return {
					timeRange: { start: st, end: et },
					pagination: {
						offset: params.offset,
						limit: params.limit,
						hasMore: page.hasMore,
						...Option.match(Option.fromUndefinedOr(page.nextOffset), {
							onNone: () => undefined,
							onSome: (nextOffset) => ({ nextOffset }),
						}),
					},
					traces: Arr.map(page.rows, (row) => ({
						traceId: row.traceId,
						rootSpanName: row.rootSpanName,
						durationMs: row.durationMs,
						spanCount: row.spanCount,
						...(row.rootless ? { rootless: true } : undefined),
						...Option.match(Option.fromUndefinedOr(row.genAi), {
							onNone: () => undefined,
							onSome: (genAi) => ({ genAi }),
						}),
						services: row.services,
						hasError: row.hasError,
						startTime: row.startTime,
					})),
					filters: {
						...Option.match(Option.fromUndefinedOr(params.service), {
							onNone: () => undefined,
							onSome: (service) => ({ service }),
						}),
						...Option.match(Option.fromUndefinedOr(params.min_span_count), {
							onNone: () => undefined,
							onSome: (minSpanCount) => ({ minSpanCount }),
						}),
						...Option.match(Option.fromUndefinedOr(params.max_span_count), {
							onNone: () => undefined,
							onSome: (maxSpanCount) => ({ maxSpanCount }),
						}),
						...Option.match(Option.fromUndefinedOr(params.root), {
							onNone: () => undefined,
							onSome: (root) => ({ root }),
						}),
						...Option.match(Option.fromUndefinedOr(params.sort), {
							onNone: () => undefined,
							onSome: (sort) => ({ sort }),
						}),
						rootOnly: false,
					},
					spanLevel: false,
					...(sizedHints.length > 0 ? { emptyHints: sizedHints } : undefined),
				}
			}
			const contradiction =
				params.has_error === undefined || params.status_code === undefined
					? false
					: params.has_error !== (params.status_code === "error")
			if (contradiction) {
				return yield* new McpInvalidInputError({
					message: `has_error=${params.has_error} and status_code=${params.status_code} cannot both hold. Pass one of them.`,
					parameter: "status_code",
				})
			}

			// One read of the window's keys answers every filter that names no scope.
			const known = yield* Effect.cached(knownAttributeKeys({ source: "traces" }, window))
			// `attribute_key` alone is an exists-check, and that stays on span attributes.
			const ownFilter = yield* scopedTraceFilters(
				"attribute_key",
				params.attribute_key
					? [
							params.attribute_value === undefined
								? { key: params.attribute_key, scope: "span" }
								: { key: params.attribute_key, value: params.attribute_value },
						]
					: [],
				known,
			)
			const rowFilters = yield* scopedTraceFilters("attribute_filters", params.attribute_filters, known)
			// Any-span conditions read spans outside the window too, so their keys are looked up as far.
			const padMs = Num.multiply(TRACE_WINDOW_PAD_HOURS, 3_600_000)
			const knownAnySpan = yield* Effect.cached(
				knownAttributeKeys(
					{ source: "traces" },
					{
						startTime: formatWarehouseDateTime(Num.subtract(parseWarehouseDateTime(st), padMs)),
						endTime: formatWarehouseDateTime(Num.sum(parseWarehouseDateTime(et), padMs)),
					},
				),
			)
			const anySpanFilters = yield* scopedTraceFilters(
				"any_span_filters",
				params.any_span_filters,
				knownAnySpan,
				MAX_ANY_SPAN_FILTERS,
			)
			if (spanLevel && anySpanFilters.length > 0) {
				return yield* new McpInvalidInputError({
					message:
						"any_span_filters requires trace rows. Set root_only=true, or move the conditions to attribute_filters to apply them to the matched span.",
					parameter: "any_span_filters",
				})
			}
			const anySpanRefusal = anySpanFilterRefusal(anySpanFilters)
			if (Option.isSome(anySpanRefusal)) {
				return yield* new McpInvalidInputError({
					message: anySpanRefusal.value,
					parameter: "any_span_filters",
					example: 'any_span_filters=[{"key":"db.system","value":"postgresql"}]',
				})
			}

			const spanKind = Option.getOrUndefined(
				Option.map(Option.fromUndefinedOr(params.span_kind), (span_kind) =>
					spanFieldFilter("span.kind", span_kind),
				),
			)
			const statusCode = Option.getOrUndefined(
				Option.map(Option.fromUndefinedOr(params.status_code), (status_code) =>
					spanFieldFilter("status.code", status_code),
				),
			)
			const spanFieldFilters: ReadonlyArray<EngineAttributeFilter> = [
				...(spanKind === undefined ? [] : [spanKind]),
				...(statusCode === undefined ? [] : [statusCode]),
				...(params.status_message === undefined || params.status_message === ""
					? []
					: [{ key: "status.message", mode: "contains" as const, value: params.status_message }]),
			]
			const allRowFilters = [...ownFilter, ...rowFilters]
			const spanFilters = [...filtersOn(allRowFilters, "span"), ...spanFieldFilters]
			const resourceFilters = filtersOn(allRowFilters, "resource")
			yield* Effect.annotateCurrentSpan({
				"maple.ai.attribute_filters": Num.sum(allRowFilters.length, spanFieldFilters.length),
				"maple.ai.any_span_filters": anySpanFilters.length,
			})
			const search = (spanNameMatch: SpanNameMatch | undefined) =>
				withTenantExecutor(
					searchTraces({
						timeRange: { startTime: st, endTime: et },
						...Option.match(Option.fromUndefinedOr(params.service), {
							onNone: () => undefined,
							onSome: (service) => ({ service }),
						}),
						...Option.match(Option.fromUndefinedOr(params.span_name), {
							onNone: () => undefined,
							onSome: (span_name) => ({ spanName: span_name }),
						}),
						...Option.match(Option.fromUndefinedOr(spanNameMatch), {
							onNone: () => undefined,
							onSome: (spanNameMatch) => ({ spanNameMatchMode: spanNameMatch }),
						}),
						...Option.match(Option.fromUndefinedOr(environment), {
							onNone: () => undefined,
							onSome: (environment) => ({ environment }),
						}),
						...Option.match(Option.fromUndefinedOr(params.has_error), {
							onNone: () => undefined,
							onSome: (has_error) => ({ hasError: has_error }),
						}),
						...Option.match(Option.fromUndefinedOr(params.min_duration_ms), {
							onNone: () => undefined,
							onSome: (min_duration_ms) => ({ minDurationMs: min_duration_ms }),
						}),
						...Option.match(Option.fromUndefinedOr(params.max_duration_ms), {
							onNone: () => undefined,
							onSome: (max_duration_ms) => ({ maxDurationMs: max_duration_ms }),
						}),
						...Option.match(Option.fromUndefinedOr(params.http_method), {
							onNone: () => undefined,
							onSome: (http_method) => ({ httpMethod: http_method }),
						}),
						...Option.match(Option.fromUndefinedOr(params.trace_id), {
							onNone: () => undefined,
							onSome: (trace_id) => ({ traceId: trace_id }),
						}),
						...(spanFilters.length > 0 ? { attributeFilters: spanFilters } : undefined),
						...(resourceFilters.length > 0
							? { resourceAttributeFilters: resourceFilters }
							: undefined),
						...(anySpanFilters.length > 0
							? { anySpanFilters: Arr.map(anySpanFilters, echoedFilter) }
							: undefined),
						rootOnly,
						spanLevel,
						limit: params.limit,
						offset: params.offset,
					}),
				).pipe(
					Effect.catchTags(warehouseToMcpHandlers("search_traces")),
					// A service filter does not shrink an any-span read: it scans every service's spans.
					Effect.catchTag("@maple/mcp/errors/McpQueryBudgetError", (error) =>
						Effect.fail(
							anySpanFilters.length > 0 && error.setting !== "max_threads"
								? new McpQueryBudgetError({
										message: ANY_SPAN_BUDGET_GUIDANCE,
										pipeName: error.pipeName,
										setting: error.setting,
									})
								: error,
						),
					),
				)

			// An exact name prunes on idx_span_name and a miss costs almost nothing; a substring
			// reads every SpanName in the window, so it only runs when the exact name matched nothing.
			const firstMatch: SpanNameMatch | undefined =
				params.span_name === undefined ? undefined : (params.span_name_match ?? "exact")
			const first = yield* search(firstMatch)
			// Only on the first page: past it, an empty exact page means the exact matches ran out.
			const fallBack =
				firstMatch === "exact" &&
				params.span_name_match === undefined &&
				params.offset === 0 &&
				first.spans.length === 0 &&
				!first.pagination.hasMore
			const result = fallBack ? yield* search("contains") : first
			const spanNameMatch = fallBack ? "contains" : firstMatch
			yield* Effect.annotateCurrentSpan({
				"maple.ai.span_name_match": spanNameMatch ?? "none",
				"maple.ai.span_name_fallback": fallBack,
			})

			const spans = result.spans
			yield* Effect.annotateCurrentSpan("result.rowCount", spans.length)
			// One key seek of the trace index for the page; a span-level row is a span, not a trace.
			const sizes = spanLevel
				? {}
				: yield* traceSizes(
						Arr.map(spans, (s) => s.traceId),
						window,
					)
			// And one of the GenAI span index: empty for a page with no GenAI trace.
			const genAi = spanLevel
				? {}
				: yield* traceGenAi(
						Arr.map(spans, (s) => s.traceId),
						rowsExtent(window, spans),
					)
			const hasMore = result.pagination.hasMore
			const nextOffset = result.pagination.nextOffset ?? Num.sum(params.offset, spans.length)
			const emptyHints =
				spans.length === 0 && !hasMore && params.offset === 0
					? yield* emptyResultHints(
							{
								service: params.service,
								environments: typeof environment === "string" ? [environment] : environment,
								attributeKey: params.attribute_key,
							},
							window,
						)
					: []

			return {
				timeRange: { start: st, end: et },
				...Option.match(Option.fromUndefinedOr(result.coveredFrom), {
					onNone: () => undefined,
					onSome: (coveredFrom) => ({ coveredFrom }),
				}),
				pagination: {
					offset: params.offset,
					limit: params.limit,
					hasMore,
					// Keep hasMore truthful, but never offer an offset the decoder would clamp.
					...(hasMore && nextOffset <= MAX_TRACE_SEARCH_OFFSET ? { nextOffset } : undefined),
				},
				// The row reads one span of its trace; the span count and root state come from the index.
				traces: Arr.map(spans, (s) =>
					withTraceGenAi(
						withTraceSize(
							{
								traceId: s.traceId,
								...(s.spanId ? { spanId: s.spanId } : undefined),
								rootSpanName: s.spanName,
								durationMs: s.durationMs,
								services: [s.serviceName],
								hasError: s.statusCode === "Error",
								...(s.timestamp ? { startTime: s.timestamp } : undefined),
								resourceAttributes: s.resourceAttributes,
							},
							sizes,
						),
						genAi,
					),
				),
				filters: {
					...Option.match(Option.fromUndefinedOr(params.service), {
						onNone: () => undefined,
						onSome: (service) => ({ service }),
					}),
					...Option.match(Option.fromUndefinedOr(params.has_error), {
						onNone: () => undefined,
						onSome: (has_error) => ({ hasError: has_error }),
					}),
					...Option.match(Option.fromUndefinedOr(params.min_duration_ms), {
						onNone: () => undefined,
						onSome: (min_duration_ms) => ({ minDurationMs: min_duration_ms }),
					}),
					...Option.match(Option.fromUndefinedOr(params.max_duration_ms), {
						onNone: () => undefined,
						onSome: (max_duration_ms) => ({ maxDurationMs: max_duration_ms }),
					}),
					...Option.match(Option.fromUndefinedOr(params.http_method), {
						onNone: () => undefined,
						onSome: (http_method) => ({ httpMethod: http_method }),
					}),
					...Option.match(Option.fromUndefinedOr(params.span_name), {
						onNone: () => undefined,
						onSome: (span_name) => ({ spanName: span_name }),
					}),
					...Option.match(Option.fromUndefinedOr(spanNameMatch), {
						onNone: () => undefined,
						onSome: (spanNameMatch) => ({ spanNameMatch }),
					}),
					...Option.match(Option.fromUndefinedOr(params.trace_id), {
						onNone: () => undefined,
						onSome: (trace_id) => ({ traceId: trace_id }),
					}),
					...Option.match(Option.fromUndefinedOr(params.attribute_key), {
						onNone: () => undefined,
						onSome: (attribute_key) => ({ attributeKey: attribute_key }),
					}),
					...Option.match(Option.fromUndefinedOr(params.attribute_value), {
						onNone: () => undefined,
						onSome: (attribute_value) => ({ attributeValue: attribute_value }),
					}),
					...Option.match(Option.fromUndefinedOr(spanKind?.value), {
						onNone: () => undefined,
						onSome: (value) => ({ spanKind: value }),
					}),
					...Option.match(Option.fromUndefinedOr(statusCode?.value), {
						onNone: () => undefined,
						onSome: (value) => ({ statusCode: value }),
					}),
					...(params.status_message === undefined || params.status_message === ""
						? undefined
						: { statusMessage: params.status_message }),
					...(rowFilters.length > 0
						? { attributeFilters: Arr.map(rowFilters, echoedFilter) }
						: undefined),
					...(anySpanFilters.length > 0
						? { anySpanFilters: Arr.map(anySpanFilters, echoedFilter) }
						: undefined),
					...Option.match(Option.fromUndefinedOr(params.environment), {
						onNone: () => undefined,
						onSome: (environment) => ({ environment }),
					}),
					...Option.match(Option.fromUndefinedOr(params.sort), {
						onNone: () => undefined,
						onSome: (sort) => ({ sort }),
					}),
					...Option.match(Option.fromUndefinedOr(environments), {
						onNone: () => undefined,
						onSome: (environments) => ({ environments }),
					}),
					rootOnly,
				},
				spanLevel,
				...(emptyHints.length > 0 ? { emptyHints } : undefined),
			}
		}),
		render: (output) => {
			const { filters, pagination } = output
			const noun = output.spanLevel ? "matching spans" : "traces"
			const scope: ReadonlyArray<readonly [string, string | undefined]> = [
				["Time range", `${output.timeRange.start} to ${output.timeRange.end}`],
				["Service", filters.service],
				[
					"Environment",
					filters.environments ? Arr.join(filters.environments, ", ") : filters.environment,
				],
				[
					"Status",
					Option.getOrUndefined(
						Option.map(Option.fromUndefinedOr(filters.hasError), (hasError) =>
							hasError ? "Error only" : "non-Error only",
						),
					),
				],
				[
					"Span name",
					filters.spanName === undefined
						? undefined
						: filters.spanNameMatch === "contains"
							? `contains "${filters.spanName}" (case-insensitive)`
							: filters.spanName,
				],
				["Span kind", filters.spanKind],
				["Status code", filters.statusCode],
				[
					"Status message",
					Option.getOrUndefined(
						Option.map(
							Option.fromUndefinedOr(filters.statusMessage),
							(statusMessage) => `contains "${statusMessage}"`,
						),
					),
				],
				[
					output.spanLevel ? "On the matched span" : "On the entry span",
					Option.getOrUndefined(
						Option.map(Option.fromUndefinedOr(filters.attributeFilters), (attributeFilters) =>
							Arr.join(Arr.map(attributeFilters, describeFilter), "; "),
						),
					),
				],
				[
					"On any span",
					Option.getOrUndefined(
						Option.map(
							Option.fromUndefinedOr(filters.anySpanFilters),
							(anySpanFilters) =>
								`${Arr.join(Arr.map(anySpanFilters, describeFilter), "; ")} (spans starting within ${PAD_HOURS} of the window)`,
						),
					),
				],
				["Span count", spanCountScope(filters.minSpanCount, filters.maxSpanCount)],
				[
					"Root span",
					Option.getOrUndefined(
						Option.map(Option.fromUndefinedOr(filters.root), (root) => ROOT_SCOPES[root]),
					),
				],
				["Sort", filters.sort === "span_count" ? "most spans first" : undefined],
				[
					"Offset",
					pagination === undefined || pagination.offset === 0
						? undefined
						: String(pagination.offset),
				],
			]
			const title = output.spanLevel ? "Matching Spans" : "Traces"
			// The GenAI column is drawn only for a page that holds a GenAI trace.
			const showGenAi = Arr.some(output.traces, (t) => t.genAi !== undefined)
			const nextOffset = pagination?.nextOffset
			const notices: string[] = []
			if (output.coveredFrom !== undefined)
				notices.push(
					`Only ${output.coveredFrom} to ${output.timeRange.end} was searched: the earlier part did not finish within the query limits. Set \`service\` or query the earlier part with its own end_time.`,
				)
			const sizeSearch = isSizeSearch(sizeParamsOf(filters))
			if (Arr.some(output.traces, (t) => t.rootless === true))
				notices.push(rootlessNotice(sizeSearch ? "index" : "entry"))
			// A full page at the deepest offset: there is no next page to name.
			if (pagination?.hasMore && nextOffset === undefined)
				notices.push(sizeSearch ? SIZE_PAGE_END_NOTICE : TRACE_PAGE_LIMIT_NOTICE)
			const nextPage = Option.getOrUndefined(
				Option.map(Option.fromUndefinedOr(nextOffset), (nextOffset) =>
					doc.next("search_traces", traceSearchArgs(output, nextOffset), "the next page"),
				),
			)
			if (output.traces.length === 0) {
				if (pagination?.hasMore) {
					return {
						title,
						scope,
						blocks: [],
						notices,
						...Option.match(Option.fromUndefinedOr(nextPage), {
							onNone: () => undefined,
							onSome: (nextPage) => ({
								truncation: { shown: 0, noun, next: nextPage },
								next: [nextPage],
							}),
						}),
					}
				}
				// A span count or root search judges only the traces the index holds measures for.
				const unmeasuredSkipped = skipsUnmeasured(sizeParamsOf(filters))
				return {
					title,
					scope,
					blocks: [],
					notices,
					empty: {
						message: unmeasuredSkipped
							? UNMEASURED_EMPTY.message
							: `No ${noun} found matching the filters in this window.`,
						hints: [
							...(output.emptyHints ?? []),
							...(unmeasuredSkipped ? [UNMEASURED_EMPTY.hint] : []),
							"Widen start_time/end_time, or drop filters.",
							"span_name matches exactly, then as a case-insensitive substring; explore_attributes lists attribute keys and values.",
						],
					},
				}
			}
			return {
				title,
				scope,
				notices,
				blocks: [
					output.spanLevel
						? doc.table(
								[
									"Start",
									"Trace ID",
									"Span ID",
									"Span Name",
									"Service",
									"Duration",
									"Status",
								],
								Arr.map(output.traces, (t) => [
									startCell(t.startTime),
									t.traceId,
									t.spanId ?? "",
									truncate(t.rootSpanName, 40),
									Arr.join(t.services, ", "),
									formatDurationFromMs(t.durationMs),
									t.hasError ? "Error" : "",
								]),
							)
						: doc.table(
								[
									"Start",
									"Trace ID",
									"Root Span",
									"Duration",
									"Spans",
									"Service",
									"Error",
									...(showGenAi ? ["GenAI"] : []),
								],
								Arr.map(output.traces, (t) => [
									startCell(t.startTime),
									t.traceId,
									rootSpanCell(t),
									formatDurationFromMs(t.durationMs),
									spanCountCell(t.spanCount),
									Arr.join(t.services, ", "),
									t.hasError ? "Yes" : "",
									...(showGenAi ? [genAiCell(t.genAi)] : []),
								]),
							),
				],
				...Option.match(Option.fromUndefinedOr(nextPage), {
					onNone: () => undefined,
					onSome: (nextPage) => ({
						truncation: {
							shown: output.traces.length,
							noun,
							next: nextPage,
						},
					}),
				}),
				next: [
					...Arr.map(output.traces.slice(0, 3), (t) =>
						doc.next(
							"inspect_trace",
							{ trace_id: t.traceId, timestamp: hintOf(t.startTime) },
							"full span tree",
						),
					),
					...Arr.flatMap(output.traces.slice(0, output.spanLevel ? 1 : 0), (t) =>
						t.spanId === undefined
							? []
							: [
									doc.next(
										"inspect_span",
										{
											trace_id: t.traceId,
											span_id: t.spanId,
											timestamp: hintOf(t.startTime),
										},
										"every attribute of the matching span",
									),
								],
					),
				],
			}
		},
	})
}
