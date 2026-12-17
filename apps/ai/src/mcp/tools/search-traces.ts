import { McpInvalidInputError, McpQueryBudgetError, type McpToolRegistrar } from "./types"
import { warehouseToMcpHandlers } from "../lib/map-warehouse-error"
import { withTenantExecutor } from "../lib/query-warehouse"
import { CurrentMcpTenant } from "../tenant"
import { MCP_SEARCH_MAX_HOURS } from "../lib/time"
import { formatDurationFromMs, toSecondTimestamp, truncate } from "../lib/format"
import * as P from "../lib/params"
import { doc } from "../lib/tool-doc"
import { Number as Num, Effect, Option, Schema, Array as Arr, String as Str } from "effect"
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
import { stringifyJson } from "../lib/json"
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
	startTime === undefined ? undefined : toSecondTimestamp(startTime)
const startCell = (startTime: string | undefined) => hintOf(startTime) ?? ""

const SPAN_NAME_MATCHES = ["exact", "contains"] as const
type SpanNameMatch = (typeof SPAN_NAME_MATCHES)[number]

const ANY_SPAN_BUDGET_GUIDANCE =
	"The search ran past its limits: each any_span_filters condition reads the spans of every service in the window, so `service` does not make it cheaper. " +
	"Narrow start_time/end_time, drop a condition, or add an attribute condition with an exact value that few spans carry: kind, status and negated conditions are then matched among its traces only."

const WINDOW = P.timeWindow({ defaultHours: 6, maxHours: MCP_SEARCH_MAX_HOURS })
// An any-span condition reads every span in the window, so those searches get a shorter one.
const ANY_SPAN_WINDOW = P.timeWindow({ defaultHours: 6, maxHours: MAX_ANY_SPAN_WINDOW_HOURS })
const PAD_HOURS = `${TRACE_WINDOW_PAD_HOURS} hour${TRACE_WINDOW_PAD_HOURS === 1 ? "" : "s"}`
/** The spans an any-span condition can see, as the parameter and each result say it. */
const ANY_SPAN_REACH = `Only spans that start within ${PAD_HOURS} of the window are read: a span of the trace further out neither matches a condition nor fails a negated one.`

const FILTER_ENTRY =
	"{key, value}; `mode` is equals (the default), contains, has (the attribute holds a JSON array and `value` is one of its elements), exists (no value), gt, gte, lt, lte (a numeric value), or in (with `values`, an array of strings); `negated: true` inverts it; `scope` is span or resource, resolved from the known keys when omitted"

/** A filter list as the next page's argument. */
const filterListArg = (filters: ReadonlyArray<unknown> | undefined) =>
	filters === undefined || filters.length === 0 ? undefined : stringifyJson(filters)

export function registerSearchTracesTool(server: McpToolRegistrar) {
	server.define({
		name: "search_traces",
		title: "Search Traces",
		description:
			"Find traces, newest first, by service, duration, error status, span kind, status, HTTP method, span name, or attributes. By default one row per trace comes back and every filter but `any_span_filters` applies to the trace's entry span (its root, or a Server or Consumer span): service, environment, duration, has_error, span_kind, status_code, status_message, http_method, attribute_key and attribute_filters. `any_span_filters` matches on any span of the trace, each condition on its own, so two conditions may hold on different spans. With `span_name` or `span_level=true`, unless `root_only=true`, every span is searched, each row is a matching span, and those filters apply to that span; `any_span_filters` is not available there. Each row has the full trace id, span id and start time; pass the start as inspect_trace `timestamp`. There is no free-text search: log text is search_logs. For the slowest traces ranked by duration with percentiles, use find_slow_traces. explore_attributes lists attribute keys and values.",
		parameters: Schema.Struct({
			...WINDOW.fields,
			service: P.service(
				"Only this service (exact `service.name`), matched on the entry span, or on every span in span-level searches",
			),
			environment: P.environment(),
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
			offset: P.offset({ max: 10_000 }),
			limit: P.limit({ default: 20, max: 200, noun: "traces" }),
		}),
		aliases: P.SERVICE_ALIASES,
		untrustedOutput: true,
		hints: { readOnly: true },
		permission: "telemetry:read",
		phrases: ["Searching traces", "Looking through traces"],
		handler: Effect.fn("McpTool.searchTraces")(function* (params) {
			const anySpanSearch = (params.any_span_filters ?? []).length > 0
			const { st, et } = yield* (anySpanSearch ? ANY_SPAN_WINDOW : WINDOW).resolve(
				params,
				"search_traces",
			)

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

			const rootOnly = params.root_only ?? false
			const spanLevel = (params.span_name !== undefined || params.span_level === true) && !rootOnly
			const window = { startTime: st, endTime: et }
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

			const spanKind =
				params.span_kind === undefined ? undefined : spanFieldFilter("span.kind", params.span_kind)
			const statusCode =
				params.status_code === undefined
					? undefined
					: spanFieldFilter("status.code", params.status_code)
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
						...(params.service === undefined ? undefined : { service: params.service }),
						...(params.span_name === undefined ? undefined : { spanName: params.span_name }),
						...(spanNameMatch === undefined ? undefined : { spanNameMatchMode: spanNameMatch }),
						...(params.environment === undefined
							? undefined
							: { environment: params.environment }),
						...(params.has_error === undefined ? undefined : { hasError: params.has_error }),
						...(params.min_duration_ms === undefined
							? undefined
							: { minDurationMs: params.min_duration_ms }),
						...(params.max_duration_ms === undefined
							? undefined
							: { maxDurationMs: params.max_duration_ms }),
						...(params.http_method === undefined
							? undefined
							: { httpMethod: params.http_method }),
						...(params.trace_id === undefined ? undefined : { traceId: params.trace_id }),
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
			const hasMore = result.pagination.hasMore
			const emptyHints =
				spans.length === 0 && !hasMore && params.offset === 0
					? yield* emptyResultHints(
							{
								service: params.service,
								environments:
									params.environment === undefined ? undefined : [params.environment],
								attributeKey: params.attribute_key,
							},
							window,
						)
					: []

			return {
				timeRange: { start: st, end: et },
				...(result.coveredFrom === undefined ? undefined : { coveredFrom: result.coveredFrom }),
				pagination: {
					offset: params.offset,
					limit: params.limit,
					hasMore,
					...(hasMore
						? { nextOffset: result.pagination.nextOffset ?? Num.sum(params.offset, spans.length) }
						: undefined),
				},
				// No spanCount: these rows read one span per trace and cannot count the rest.
				traces: Arr.map(spans, (s) => ({
					traceId: s.traceId,
					...(s.spanId ? { spanId: s.spanId } : undefined),
					rootSpanName: s.spanName,
					durationMs: s.durationMs,
					services: [s.serviceName],
					hasError: s.statusCode === "Error",
					...(s.timestamp ? { startTime: s.timestamp } : undefined),
					resourceAttributes: s.resourceAttributes,
				})),
				filters: {
					...(params.service === undefined ? undefined : { service: params.service }),
					...(params.has_error === undefined ? undefined : { hasError: params.has_error }),
					...(params.min_duration_ms === undefined
						? undefined
						: { minDurationMs: params.min_duration_ms }),
					...(params.max_duration_ms === undefined
						? undefined
						: { maxDurationMs: params.max_duration_ms }),
					...(params.http_method === undefined ? undefined : { httpMethod: params.http_method }),
					...(params.span_name === undefined ? undefined : { spanName: params.span_name }),
					...(spanNameMatch === undefined ? undefined : { spanNameMatch }),
					...(params.trace_id === undefined ? undefined : { traceId: params.trace_id }),
					...(params.attribute_key === undefined
						? undefined
						: { attributeKey: params.attribute_key }),
					...(params.attribute_value === undefined
						? undefined
						: { attributeValue: params.attribute_value }),
					...(spanKind?.value === undefined ? undefined : { spanKind: spanKind.value }),
					...(statusCode?.value === undefined ? undefined : { statusCode: statusCode.value }),
					...(params.status_message === undefined || params.status_message === ""
						? undefined
						: { statusMessage: params.status_message }),
					...(rowFilters.length > 0
						? { attributeFilters: Arr.map(rowFilters, echoedFilter) }
						: undefined),
					...(anySpanFilters.length > 0
						? { anySpanFilters: Arr.map(anySpanFilters, echoedFilter) }
						: undefined),
					...(params.environment === undefined ? undefined : { environment: params.environment }),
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
				["Environment", filters.environment],
				[
					"Status",
					filters.hasError === undefined
						? undefined
						: filters.hasError
							? "Error only"
							: "non-Error only",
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
					filters.statusMessage === undefined ? undefined : `contains "${filters.statusMessage}"`,
				],
				[
					output.spanLevel ? "On the matched span" : "On the entry span",
					filters.attributeFilters === undefined
						? undefined
						: Arr.join(Arr.map(filters.attributeFilters, describeFilter), "; "),
				],
				[
					"On any span",
					filters.anySpanFilters === undefined
						? undefined
						: `${Arr.join(Arr.map(filters.anySpanFilters, describeFilter), "; ")} (spans starting within ${PAD_HOURS} of the window)`,
				],
				[
					"Offset",
					pagination === undefined || pagination.offset === 0
						? undefined
						: String(pagination.offset),
				],
			]
			const title = output.spanLevel ? "Matching Spans" : "Traces"
			const partial =
				output.coveredFrom === undefined
					? undefined
					: {
							notices: [
								`Only ${output.coveredFrom} to ${output.timeRange.end} was searched: the earlier part did not finish within the query limits. Set \`service\` or query the earlier part with its own end_time.`,
							],
						}
			const nextOffset = pagination?.nextOffset
			const nextPage =
				nextOffset === undefined
					? undefined
					: doc.next(
							"search_traces",
							{
								start_time: output.timeRange.start,
								end_time: output.timeRange.end,
								service: filters.service,
								environment: filters.environment,
								has_error: filters.hasError,
								min_duration_ms: filters.minDurationMs,
								max_duration_ms: filters.maxDurationMs,
								http_method: filters.httpMethod,
								span_name: filters.spanName,
								span_name_match: filters.spanNameMatch,
								trace_id: filters.traceId,
								attribute_key: filters.attributeKey,
								attribute_value: filters.attributeValue,
								span_kind:
									filters.spanKind === undefined
										? undefined
										: Str.toLowerCase(filters.spanKind),
								status_code:
									filters.statusCode === undefined
										? undefined
										: Str.toLowerCase(filters.statusCode),
								status_message: filters.statusMessage,
								attribute_filters: filterListArg(filters.attributeFilters),
								any_span_filters: filterListArg(filters.anySpanFilters),
								span_level:
									output.spanLevel && filters.spanName === undefined ? true : undefined,
								root_only: filters.rootOnly ? true : undefined,
								limit: pagination?.limit,
								offset: nextOffset,
							},
							"the next page",
						)
			if (output.traces.length === 0) {
				if (pagination?.hasMore && nextPage !== undefined) {
					return {
						title,
						scope,
						blocks: [],
						...partial,
						truncation: {
							shown: 0,
							noun,
							next: nextPage,
						},
						next: [nextPage],
					}
				}
				return {
					title,
					scope,
					blocks: [],
					...partial,
					empty: {
						message: `No ${noun} found matching the filters in this window.`,
						hints: [
							...(output.emptyHints ?? []),
							"Widen start_time/end_time, or drop filters.",
							"span_name matches exactly, then as a case-insensitive substring; explore_attributes lists attribute keys and values.",
						],
					},
				}
			}
			return {
				title,
				scope,
				...partial,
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
								["Start", "Trace ID", "Root Span", "Duration", "Service", "Error"],
								Arr.map(output.traces, (t) => [
									startCell(t.startTime),
									t.traceId,
									truncate(t.rootSpanName, 30),
									formatDurationFromMs(t.durationMs),
									Arr.join(t.services, ", "),
									t.hasError ? "Yes" : "",
								]),
							),
				],
				...(nextPage === undefined
					? undefined
					: {
							truncation: {
								shown: output.traces.length,
								noun,
								next: nextPage,
							},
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
