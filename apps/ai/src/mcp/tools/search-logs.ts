import type { McpToolRegistrar } from "./types"
import { warehouseToMcpHandlers } from "../lib/map-warehouse-error"
import { CurrentMcpTenant } from "../tenant"
import { MCP_SEARCH_MAX_HOURS } from "../lib/time"
import { formatNumber, logAttributeLines, toSecondTimestamp, untrustedText } from "../lib/format"
import * as P from "../lib/params"
import { logTimes } from "../lib/format-query-result"
import { doc } from "../lib/tool-doc"
import { Number as Num, Effect, Option, Schema, Array as Arr, Record as Rec, String as Str } from "effect"
import { searchLogs } from "@maple/query-engine/observability"
import {
	LOG_ATTRIBUTE_FIELDS,
	LOG_LEVEL_FIELDS,
	LOG_SEVERITIES,
	logFilterArgs,
	logFilterScope,
	resolveLogFilters,
} from "../lib/log-filters"
import { provideWarehouseExecutorFromTenant } from "@maple/backend-core/warehouse/WarehouseQueryService"
import { emptyResultHints } from "../lib/empty-result-hints"
import { TRACE_PAGE_LIMIT_NOTICE } from "./trace-search-args"

const MAX_LOG_SEARCH_OFFSET = 10_000

const WINDOW = P.timeWindow({ defaultHours: 6, maxHours: MCP_SEARCH_MAX_HOURS })
/** A trace or span lookup without a start_time: the trace may be older than the 6h default. */
const TRACE_WINDOW = P.timeWindow({ defaultHours: MCP_SEARCH_MAX_HOURS, maxHours: MCP_SEARCH_MAX_HOURS })

// query_data reads the levels from here.
export { LOG_SEVERITIES }

/** The most entries one page returns with `include_attributes`: more would not fit the text budget. */
const FULL_RECORD_LIMIT = 10
/** A body's rendered length with `include_attributes`; the structured output keeps all of it. */
const FULL_BODY_CHARS = 2000

export function registerSearchLogsTool(server: McpToolRegistrar) {
	server.define({
		name: "search_logs",
		title: "Search Logs",
		description:
			"Individual log entries, newest first, filtered by service, environment, severity, body text, trace, span, event name, or any log or resource attribute (attribute_filters: k8s.pod.name, host.name, http.route). An entry that is an OTel event (a named, structured occurrence such as a checkout or a feature flag evaluation, sent with an event name) carries `eventName` and is shown with `event=<name>`; an ordinary log carries none. The name is read from the record itself, so entries of any age have it. Cause-bearing attributes (log.error, error.*, exception.*) are shown under each entry; include_attributes shows the whole record. When the match is too large to read, use mine_log_patterns instead. inspect_trace shows the full trace behind an entry. Freshly ingested logs take ~30s to appear.",
		parameters: Schema.Struct({
			...WINDOW.fields,
			service: P.service(),
			environment: P.environment(),
			...LOG_LEVEL_FIELDS,
			search: P.optionalText(
				"Substring of the log body. Scans every body in the window: pair it with `service` or a short window",
			),
			trace_id: P.optionalText(
				"Only logs under this trace. Without start_time, searches the last 7 days instead of 6 hours.",
			),
			span_id: P.optionalText("Only logs under this span"),
			...LOG_ATTRIBUTE_FIELDS,
			include_attributes: P.optionalFlag(
				`Show every log and resource attribute of each entry (values cut at 300 characters) and its body up to ${FULL_BODY_CHARS} characters, not only the cause-bearing attributes. Large: limit is capped at ${FULL_RECORD_LIMIT} entries a page, so use it with a trace_id or tight filters and page with offset`,
			),
			offset: P.offset({ max: MAX_LOG_SEARCH_OFFSET }),
			limit: P.limit({ default: 30, max: 200, noun: "logs" }),
		}),
		aliases: { ...P.SERVICE_ALIASES, query: "search" },
		untrustedOutput: true,
		hints: { readOnly: true },
		permission: "telemetry:read",
		phrases: ["Searching logs", "Reading through logs"],
		handler: Effect.fn("McpTool.searchLogs")(function* (params) {
			const byTrace =
				(params.trace_id !== undefined || params.span_id !== undefined) &&
				params.start_time === undefined
			const { st, et } = yield* (byTrace ? TRACE_WINDOW : WINDOW).resolve(params, "search_logs")
			const tenant = yield* CurrentMcpTenant
			const resolved = yield* resolveLogFilters(params, { startTime: st, endTime: et })
			const fullRecords = params.include_attributes === true
			const limit = fullRecords ? Num.ReducerMin.combine(params.limit, FULL_RECORD_LIMIT) : params.limit
			const decisions = [
				...resolved.decisions,
				...(limit < params.limit
					? [`limit: capped at ${FULL_RECORD_LIMIT} entries a page with include_attributes`]
					: []),
			]
			yield* Effect.annotateCurrentSpan({
				orgId: tenant.orgId,
				"maple.ai.service": params.service ?? "all",
				"maple.ai.severity": params.severity ?? "all",
				"maple.ai.min_severity": params.min_severity ?? "none",
				"maple.ai.attribute_filters": resolved.filters.attributeFilters?.length ?? 0,
				"maple.ai.include_attributes": fullRecords,
				"maple.ai.limit": limit,
				"maple.ai.offset": params.offset,
			})

			const result = yield* searchLogs({
				timeRange: { startTime: st, endTime: et },
				...resolved.input,
				...(fullRecords ? { includeAttributes: true } : undefined),
				limit,
				offset: params.offset,
			}).pipe(
				provideWarehouseExecutorFromTenant(tenant),
				Effect.catchTags(warehouseToMcpHandlers("search_logs")),
			)

			yield* Effect.annotateCurrentSpan("result.rowCount", result.logs.length)
			const hasMore = result.pagination.hasMore
			const nextOffset = Num.sum(params.offset, result.logs.length)
			const emptyHints =
				result.logs.length === 0 && params.offset === 0
					? [
							...(yield* emptyResultHints(
								{
									service: params.service,
									...Option.match(Option.fromUndefinedOr(params.environment), {
										onNone: () => undefined,
										onSome: (environment) => ({ environments: [environment] }),
									}),
								},
								{ startTime: st, endTime: et },
								{ source: "logs" },
							)),
							...resolved.emptyHints,
						]
					: []

			return {
				timeRange: { start: st, end: et },
				totalCount: result.total,
				...(result.totalIsLowerBound === true ? { totalIsLowerBound: true } : undefined),
				pagination: {
					offset: params.offset,
					limit,
					hasMore,
					total: result.total,
					...(hasMore && nextOffset <= MAX_LOG_SEARCH_OFFSET ? { nextOffset } : undefined),
				},
				logs: Arr.map(result.logs, (l) => ({
					timestamp: l.timestamp,
					severityText: l.severityText,
					serviceName: l.serviceName,
					body: l.body,
					...(l.traceId ? { traceId: l.traceId } : undefined),
					...(l.spanId ? { spanId: l.spanId } : undefined),
					...Option.match(Option.fromUndefinedOr(l.eventName), {
						onNone: () => undefined,
						onSome: (eventName) => ({ eventName }),
					}),
					...(Rec.keys(l.keyAttributes).length > 0
						? { keyAttributes: l.keyAttributes }
						: undefined),
					...Option.match(Option.fromUndefinedOr(l.attributes), {
						onNone: () => undefined,
						onSome: (attributes) => ({ attributes }),
					}),
					...Option.match(Option.fromUndefinedOr(l.resourceAttributes), {
						onNone: () => undefined,
						onSome: (resourceAttributes) => ({ resourceAttributes }),
					}),
				})),
				filters: resolved.filters,
				...(decisions.length > 0 ? { decisions } : undefined),
				...(emptyHints.length > 0 ? { emptyHints } : undefined),
			}
		}),
		render: (output) => {
			const filters = output.filters
			const scope: ReadonlyArray<readonly [string, string | undefined]> = [
				["Time range", `${output.timeRange.start} to ${output.timeRange.end}`],
				...logFilterScope(filters),
			]
			const pagingEnded =
				output.pagination?.hasMore === true && output.pagination.nextOffset === undefined
			const notices = [...(output.decisions ?? []), ...(pagingEnded ? [TRACE_PAGE_LIMIT_NOTICE] : [])]
			if (output.logs.length === 0) {
				return {
					title: "Logs",
					scope,
					notices,
					blocks: [],
					empty: {
						message: "No logs found matching the filters in this window.",
						hints: [
							...(output.emptyHints ?? []),
							"Widen start_time/end_time, or drop filters. `search` is a substring of the log body.",
							...(filters?.attributeFilters === undefined
								? []
								: [
										"explore_attributes source=logs lists the log attribute keys and values seen in the window.",
									]),
						],
					},
				}
			}
			// Full records were asked for when any entry carries its whole attribute map.
			const fullRecords = Arr.some(output.logs, (log) => log.attributes !== undefined)
			const times = logTimes(Arr.map(output.logs, (log) => log.timestamp))
			const lines = Arr.map(output.logs, (log, index) => {
				const time = times[index] ?? log.timestamp
				const sevUpper = Str.toUpperCase(log.severityText)
				const marker = sevUpper === "ERROR" || sevUpper === "FATAL" ? "●" : " "
				// Full ids: a prefix cannot be passed to inspect_trace / inspect_span.
				const span = log.spanId ? ` span=${log.spanId}` : ""
				const ref = log.traceId ? ` [trace=${log.traceId}${span}]` : ""
				const attrs = logAttributeLines(log.attributes ?? log.keyAttributes, "    ")
				const resource =
					log.resourceAttributes === undefined || Rec.isEmptyRecord(log.resourceAttributes)
						? ""
						: `\n    resource:${logAttributeLines(log.resourceAttributes, "      ")}`
				const body = untrustedText(log.body, fullRecords ? FULL_BODY_CHARS : 120)
				// An event is named before its body, which is often empty or generic on one.
				const event = log.eventName === undefined ? "" : `event=${untrustedText(log.eventName, 120)} `
				return `${marker} ${time} [${Str.padEnd(5)(log.severityText)}] ${log.serviceName}: ${event}${body}${ref}${attrs}${resource}`
			})
			const pagination = output.pagination
			const nextOffset = pagination?.nextOffset
			// One log per trace, so the hint carries a timestamp from inside that trace.
			const traceLogs = [
				...new Map(
					Arr.flatMap(output.logs, (l) => (l.traceId ? [[l.traceId, l] as const] : [])),
				).values(),
			].slice(0, 3)
			const spanPivot = output.logs.find((l) => l.spanId && l.traceId)
			return {
				title:
					output.totalIsLowerBound === true
						? `Logs (at least ${formatNumber(output.totalCount)}; the exact count did not finish)`
						: `Logs (${formatNumber(output.totalCount)} total)`,
				scope,
				notices,
				blocks: [doc.untrustedRows(lines)],
				...Option.match(Option.fromUndefinedOr(nextOffset), {
					onNone: () => undefined,
					onSome: (nextOffset) => ({
						truncation: {
							shown: output.logs.length,
							total: output.totalCount,
							noun: "logs",
							next: doc.next(
								"search_logs",
								{
									start_time: output.timeRange.start,
									end_time: output.timeRange.end,
									...logFilterArgs(filters),
									...(fullRecords ? { include_attributes: true } : undefined),
									limit: pagination?.limit,
									offset: nextOffset,
								},
								"the next page",
							),
						},
					}),
				}),
				next: [
					...Arr.map(traceLogs, (l) =>
						doc.next(
							"inspect_trace",
							{ trace_id: l.traceId, timestamp: toSecondTimestamp(l.timestamp) },
							"see full trace",
						),
					),
					...(spanPivot?.traceId && spanPivot.spanId
						? [
								doc.next(
									"inspect_span",
									{
										trace_id: spanPivot.traceId,
										span_id: spanPivot.spanId,
										timestamp: toSecondTimestamp(spanPivot.timestamp),
									},
									"full attributes for a span",
								),
							]
						: []),
				],
			}
		},
	})
}
