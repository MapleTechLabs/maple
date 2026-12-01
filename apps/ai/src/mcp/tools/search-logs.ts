import type { McpToolRegistrar } from "./types"
import { toMcpQueryError } from "../lib/map-warehouse-error"
import { CurrentMcpTenant } from "../tenant"
import { MCP_SEARCH_MAX_HOURS } from "../lib/time"
import { formatNumber, logAttributeLines, toSecondTimestamp, untrustedText } from "../lib/format"
import * as P from "../lib/params"
import { doc } from "../lib/tool-doc"
import { Effect, Schema, Array as Arr, Record as Rec, String as Str } from "effect"
import { type LogSearchFilters } from "@maple/domain/mcp-outputs"
import { searchLogs } from "@maple/query-engine/observability"
import { provideWarehouseExecutorFromTenant } from "@maple/backend/services/warehouse/WarehouseQueryService"
import { emptyResultHints } from "../lib/empty-result-hints"

const WINDOW = P.timeWindow({ defaultHours: 6, maxHours: MCP_SEARCH_MAX_HOURS })
/** A trace or span lookup without a start_time: the trace may be older than the 6h default. */
const TRACE_WINDOW = P.timeWindow({ defaultHours: MCP_SEARCH_MAX_HOURS, maxHours: MCP_SEARCH_MAX_HOURS })

/** Severity levels a log filter takes. Matched across SDK spellings (`ERROR`, `Error`, `error`). */
export const LOG_SEVERITIES = ["TRACE", "DEBUG", "INFO", "WARN", "ERROR", "FATAL"] as const

/** The filters a log tool applied, for its output. */
export const logFilters = (params: {
	readonly service?: string | undefined
	readonly severity?: string | undefined
	readonly search?: string | undefined
	readonly trace_id?: string | undefined
	readonly span_id?: string | undefined
}): typeof LogSearchFilters.Type => ({
	...(params.service === undefined ? undefined : { service: params.service }),
	...(params.severity === undefined ? undefined : { severity: params.severity }),
	...(params.search === undefined ? undefined : { search: params.search }),
	...(params.trace_id === undefined ? undefined : { traceId: params.trace_id }),
	...(params.span_id === undefined ? undefined : { spanId: params.span_id }),
})

/** The filters as a scope line: each one only when it applied. */
export const logFilterScope = (
	filters: typeof LogSearchFilters.Type | undefined,
): ReadonlyArray<readonly [string, string | undefined]> => [
	["Service", filters?.service],
	["Severity", filters?.severity],
	["Search", filters?.search === undefined ? undefined : `"${filters.search}"`],
	["Trace", filters?.traceId],
	["Span", filters?.spanId],
]

export function registerSearchLogsTool(server: McpToolRegistrar) {
	server.define({
		name: "search_logs",
		title: "Search Logs",
		description:
			"Individual log entries, newest first, filtered by service, severity, body text, trace or span. Cause-bearing attributes (log.error, error.*, exception.*) are shown under each entry. When the match is too large to read, use mine_log_patterns instead. inspect_trace shows the full trace behind an entry.",
		parameters: Schema.Struct({
			...WINDOW.fields,
			service: P.service(),
			severity: P.optionalOneOf(
				LOG_SEVERITIES,
				"Only logs at this severity level (matches every SDK spelling of it)",
			),
			search: P.optionalText(
				"Substring of the log body. Scans every body in the window: pair it with `service` or a short window",
			),
			trace_id: P.optionalText(
				"Only logs under this trace. Without start_time, searches the last 7 days instead of 6 hours.",
			),
			span_id: P.optionalText("Only logs under this span"),
			offset: P.offset({ max: 10_000 }),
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
			yield* Effect.annotateCurrentSpan({
				orgId: tenant.orgId,
				"maple.ai.service": params.service ?? "all",
				"maple.ai.severity": params.severity ?? "all",
				"maple.ai.limit": params.limit,
				"maple.ai.offset": params.offset,
			})

			const result = yield* searchLogs({
				timeRange: { startTime: st, endTime: et },
				...(params.service === undefined ? undefined : { service: params.service }),
				...(params.severity === undefined ? undefined : { severity: params.severity }),
				...(params.search === undefined ? undefined : { search: params.search }),
				...(params.trace_id === undefined ? undefined : { traceId: params.trace_id }),
				...(params.span_id === undefined ? undefined : { spanId: params.span_id }),
				limit: params.limit,
				offset: params.offset,
			}).pipe(
				provideWarehouseExecutorFromTenant(tenant),
				Effect.mapError(toMcpQueryError("search_logs")),
			)

			yield* Effect.annotateCurrentSpan("result.rowCount", result.logs.length)
			const hasMore = result.pagination.hasMore
			const emptyHints =
				result.logs.length === 0 && params.offset === 0
					? yield* emptyResultHints({ service: params.service }, { startTime: st, endTime: et })
					: []

			return {
				timeRange: { start: st, end: et },
				totalCount: result.total,
				...(result.totalIsLowerBound === true ? { totalIsLowerBound: true } : undefined),
				pagination: {
					offset: params.offset,
					limit: params.limit,
					hasMore,
					total: result.total,
					...(hasMore ? { nextOffset: params.offset + result.logs.length } : undefined),
				},
				logs: Arr.map(result.logs, (l) => ({
					timestamp: l.timestamp,
					severityText: l.severityText,
					serviceName: l.serviceName,
					body: l.body,
					...(l.traceId ? { traceId: l.traceId } : undefined),
					...(l.spanId ? { spanId: l.spanId } : undefined),
					...(Rec.keys(l.keyAttributes).length > 0
						? { keyAttributes: l.keyAttributes }
						: undefined),
				})),
				filters: logFilters(params),
				...(emptyHints.length > 0 ? { emptyHints } : undefined),
			}
		}),
		render: (output) => {
			const filters = output.filters
			const scope: ReadonlyArray<readonly [string, string | undefined]> = [
				["Time range", `${output.timeRange.start} to ${output.timeRange.end}`],
				...logFilterScope(filters),
			]
			if (output.logs.length === 0) {
				return {
					title: "Logs",
					scope,
					blocks: [],
					empty: {
						message: "No logs found matching the filters in this window.",
						hints: [
							...(output.emptyHints ?? []),
							"Widen start_time/end_time, or drop filters. `search` is a substring of the log body.",
						],
					},
				}
			}
			const lines = Arr.map(output.logs, (log) => {
				const time = Str.split(" ")(log.timestamp)[1] ?? log.timestamp
				const sevUpper = Str.toUpperCase(log.severityText)
				const marker = sevUpper === "ERROR" || sevUpper === "FATAL" ? "●" : " "
				// Full ids: a prefix cannot be passed to inspect_trace / inspect_span.
				const span = log.spanId ? ` span=${log.spanId}` : ""
				const ref = log.traceId ? ` [trace=${log.traceId}${span}]` : ""
				const attrs = logAttributeLines(log.keyAttributes, "    ")
				return `${marker} ${time} [${Str.padEnd(5)(log.severityText)}] ${log.serviceName}: ${untrustedText(log.body, 120)}${ref}${attrs}`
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
				blocks: [doc.untrusted(Arr.join(lines, "\n"))],
				...(nextOffset === undefined
					? undefined
					: {
							truncation: {
								shown: output.logs.length,
								total: output.totalCount,
								noun: "logs",
								next: doc.next(
									"search_logs",
									{
										start_time: output.timeRange.start,
										end_time: output.timeRange.end,
										service: filters?.service,
										severity: filters?.severity,
										search: filters?.search,
										trace_id: filters?.traceId,
										span_id: filters?.spanId,
										limit: pagination?.limit,
										offset: nextOffset,
									},
									"the next page",
								),
							},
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
