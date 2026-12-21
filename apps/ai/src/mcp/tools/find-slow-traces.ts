import type { McpToolRegistrar } from "./types"
import { warehouseToMcpHandlers } from "../lib/map-warehouse-error"
import { withTenantExecutor } from "../lib/query-warehouse"
import { MCP_SEARCH_MAX_HOURS } from "../lib/time"
import { formatDurationFromMs, formatNumber, toSecondTimestamp, truncate } from "../lib/format"
import * as P from "../lib/params"
import { doc } from "../lib/tool-doc"
import { TRACE_SIZE_REACH, traceSizes } from "../lib/trace-size"
import { Effect, Option, Schema, Array as Arr } from "effect"
import { findSlowTraces } from "@maple/query-engine/observability"
import {
	spanFieldFilter,
	spanKindParam,
	SPAN_KINDS,
	statusCodeParam,
	STATUS_CODES,
} from "../lib/trace-filters"

const WINDOW = P.timeWindow({ defaultHours: 6, maxHours: MCP_SEARCH_MAX_HOURS })

export function registerFindSlowTracesTool(server: McpToolRegistrar) {
	server.define({
		name: "find_slow_traces",
		title: "Find Slow Traces",
		description: `Find the slowest traces with percentile context (p50, p95, min, max). Every filter (service, environment, span_kind, status_code) matches the trace's root span only, and narrows the percentiles with the list. Each row has \`spanCount\` when the trace index holds a count for it: the spans it holds for the trace ${TRACE_SIZE_REACH}, not the whole trace, so a trace that reaches further out reads short. To search by span count use search_traces \`min_span_count\`. Use inspect_trace on slow trace_ids, with the row's Start as \`timestamp\`, to find bottleneck spans.`,
		parameters: Schema.Struct({
			...WINDOW.fields,
			service: P.service(),
			environment: P.environment(),
			span_kind: spanKindParam(
				`Only traces whose root span is of this kind: ${Arr.join(SPAN_KINDS, ", ")}`,
			),
			status_code: statusCodeParam(
				`Only traces whose root span has this status code: ${Arr.join(STATUS_CODES, ", ")}`,
			),
			limit: P.limit({ default: 10, max: 100, noun: "traces" }),
		}),
		aliases: P.SERVICE_ALIASES,
		untrustedOutput: true,
		hints: { readOnly: true },
		permission: "telemetry:read",
		phrases: ["Finding slow traces", "Looking for slow requests"],
		handler: Effect.fn("McpTool.findSlowTraces")(function* (params) {
			const { st, et } = yield* WINDOW.resolve(params, "find_slow_traces")

			// The stored spelling (`Client`, `Error`): what the root-span columns hold.
			const spanKind = Option.getOrUndefined(
				Option.map(
					Option.fromUndefinedOr(params.span_kind),
					(span_kind) => spanFieldFilter("span.kind", span_kind).value,
				),
			)
			const statusCode = Option.getOrUndefined(
				Option.map(
					Option.fromUndefinedOr(params.status_code),
					(status_code) => spanFieldFilter("status.code", status_code).value,
				),
			)
			const result = yield* withTenantExecutor(
				findSlowTraces({
					timeRange: { startTime: st, endTime: et },
					...Option.match(Option.fromUndefinedOr(params.service), {
						onNone: () => undefined,
						onSome: (service) => ({ service }),
					}),
					...Option.match(Option.fromUndefinedOr(params.environment), {
						onNone: () => undefined,
						onSome: (environment) => ({ environment }),
					}),
					...Option.match(Option.fromUndefinedOr(spanKind), {
						onNone: () => undefined,
						onSome: (spanKind) => ({ spanKind }),
					}),
					...Option.match(Option.fromUndefinedOr(statusCode), {
						onNone: () => undefined,
						onSome: (statusCode) => ({ statusCode }),
					}),
					limit: params.limit,
				}),
			).pipe(Effect.catchTags(warehouseToMcpHandlers("find_slow_traces")))
			// One key seek of the trace index for the page. Only the count: these rows are stored roots.
			const sizes = yield* traceSizes(
				Arr.map(result.traces, (t) => t.traceId),
				{ startTime: st, endTime: et },
			)

			return {
				timeRange: { start: st, end: et },
				...(result.stats === null ? undefined : { stats: result.stats }),
				traces: Arr.map(result.traces, (t) => ({
					traceId: t.traceId,
					rootSpanName: t.spanName,
					durationMs: t.durationMs,
					...Option.match(Option.fromUndefinedOr(sizes[t.traceId]), {
						onNone: () => undefined,
						onSome: (size) => ({ spanCount: size.spanCount }),
					}),
					services: [t.serviceName],
					hasError: t.statusCode === "Error",
					...(t.timestamp ? { startTime: t.timestamp } : undefined),
					resourceAttributes: t.resourceAttributes,
				})),
				...Option.match(Option.fromUndefinedOr(params.service), {
					onNone: () => undefined,
					onSome: (service) => ({ service }),
				}),
				...Option.match(Option.fromUndefinedOr(params.environment), {
					onNone: () => undefined,
					onSome: (environment) => ({ environment }),
				}),
				...Option.match(Option.fromUndefinedOr(spanKind), {
					onNone: () => undefined,
					onSome: (spanKind) => ({ spanKind }),
				}),
				...Option.match(Option.fromUndefinedOr(statusCode), {
					onNone: () => undefined,
					onSome: (statusCode) => ({ statusCode }),
				}),
			}
		}),
		render: (output) => {
			const scope: ReadonlyArray<readonly [string, string | undefined]> = [
				["Time range", `${output.timeRange.start} to ${output.timeRange.end}`],
				["Service", output.service],
				["Environment", output.environment],
				["Root span kind", output.spanKind],
				["Root status code", output.statusCode],
			]
			if (output.traces.length === 0) {
				return {
					title: "Slowest Traces",
					scope,
					blocks: [],
					empty: {
						message: "No traces found in this window.",
						hints: [
							"Widen start_time/end_time, or drop the service, environment, kind and status filters.",
						],
					},
				}
			}
			const stats = output.stats
			return {
				title: "Slowest Traces",
				scope,
				blocks: [
					...(stats === undefined
						? []
						: [
								doc.fields([
									["P50", formatDurationFromMs(stats.p50Ms)],
									["P95", formatDurationFromMs(stats.p95Ms)],
									["Min", formatDurationFromMs(stats.minMs)],
									["Max", formatDurationFromMs(stats.maxMs)],
								]),
							]),
					doc.table(
						["Start", "Trace ID", "Root Span", "Duration", "Spans", "Service", "Error"],
						Arr.map(output.traces, (t) => [
							t.startTime === undefined ? "" : toSecondTimestamp(t.startTime),
							t.traceId,
							truncate(t.rootSpanName, 30),
							formatDurationFromMs(t.durationMs),
							// Blank, not 0, for a trace the index holds no count for.
							t.spanCount === undefined ? "" : formatNumber(t.spanCount),
							Arr.join(t.services, ", "),
							t.hasError ? "Yes" : "",
						]),
					),
				],
				next: Arr.map(output.traces.slice(0, 3), (t) =>
					doc.next(
						"inspect_trace",
						{
							trace_id: t.traceId,
							timestamp: Option.getOrUndefined(
								Option.map(Option.fromUndefinedOr(t.startTime), toSecondTimestamp),
							),
						},
						"find bottleneck spans",
					),
				),
			}
		},
	})
}
