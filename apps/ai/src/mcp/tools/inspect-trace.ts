import { McpInvalidInputError, type McpToolRegistrar } from "./types"
import { warehouseToMcpHandlers } from "../lib/map-warehouse-error"
import { withTenantExecutor } from "../lib/query-warehouse"
import * as P from "../lib/params"
import { readHorizonDays } from "../lib/read-horizon"
import { buildTraceOverview, renderTraceOverview } from "../lib/render-trace"
import { Number as Num, DateTime, Effect, Option, Schema } from "effect"
import { parseWarehouseDateTime } from "@maple/query-engine"
import { inspectTrace } from "@maple/query-engine/observability"

/**
 * Render budget for a single trace overview. Traces can hold thousands of spans
 * (the SQL caps at 5_000); dumping all of them blows up the agent context.
 * `selectOverviewSpans` keeps errors, roots and the longest/structural spans up
 * to this budget — deeper inspection goes through `inspect_span` / `search_traces`.
 */
const MAX_OVERVIEW_SPANS = 60
/** Hard ceiling for `max_spans`; past this a single response stops being readable. */
const MAX_OVERVIEW_SPANS_CEILING = 300

export function registerInspectTraceTool(server: McpToolRegistrar) {
	server.define({
		name: "inspect_trace",
		title: "Inspect Trace",
		description:
			"Span tree and logs for one trace: request flow, bottlenecks, error context. Each span that recorded span events shows how many, their names and its first exception; a span whose parent is not stored is marked `orphan`, and a trace with no stored root says so. The result states when the trace was sampled (1 in N) and when it stores more spans than one read carries (spans read and spans stored). Logs show their cause attributes (log.error, error.*, exception.*). Large traces are bounded to an overview (errors and longest spans first) plus a per span name rollup (count, total/max duration, errors) of every span; raise `max_spans` for more detail. `inspect_span` gives one span's full attributes. With `timestamp` the read covers ±1h around it; without one (or when it misses) the trace is located in the trace index first, as far back as the organization keeps traces, which costs an extra lookup.",
		parameters: Schema.Struct({
			trace_id: P.traceId("The trace ID to inspect"),
			timestamp: P.optionalTimestamp(
				"Any timestamp from the trace (e.g. a search_traces Start). Reads ±1h around it and skips the trace index lookup",
			),
			errors_only: P.optionalFlag(
				"Render only error spans, their ancestors and the roots: the fastest way to read a large trace's failure without its healthy spans.",
			),
			max_spans: P.limit({
				default: MAX_OVERVIEW_SPANS,
				max: MAX_OVERVIEW_SPANS_CEILING,
				description: "Max spans to render in the tree; errors and roots are always kept",
			}),
		}),
		untrustedOutput: true,
		hints: { readOnly: true },
		permission: "telemetry:read",
		phrases: ["Inspecting a trace", "Opening a trace"],
		handler: Effect.fn("McpTool.inspectTrace")(function* ({
			trace_id,
			timestamp,
			errors_only,
			max_spans,
		}) {
			yield* Effect.annotateCurrentSpan("maple.trace.id", trace_id)
			const options = { errorsOnly: errors_only === true }
			const timestampHint = Option.getOrUndefined(
				Option.map(Option.fromUndefinedOr(timestamp), (timestamp) =>
					Option.getOrUndefined(
						Option.map(DateTime.make(parseWarehouseDateTime(timestamp)), DateTime.toDateUtc),
					),
				),
			)

			// The trace index is searched as far back as the org keeps traces, not a fixed 30 days.
			const horizonDays = yield* readHorizonDays("traces")
			const widenedLookbackHours = Num.multiply(horizonDays, 24)
			// Every projected attribute stays in the structured output; the rendered tree trims the
			// HTTP keys the span name already shows.
			const result = yield* withTenantExecutor(
				inspectTrace(trace_id, {
					...Option.match(Option.fromUndefinedOr(timestampHint), {
						onNone: () => undefined,
						onSome: (timestampHint) => ({ timestampHint }),
					}),
					includeAttributes: true,
					widenedLookbackHours,
				}),
			).pipe(
				Effect.catchTags({
					...warehouseToMcpHandlers("span_hierarchy"),
					SchemaError: () =>
						Effect.fail(
							new McpInvalidInputError({
								message:
									"trace_id must be a non-empty trace ID with no surrounding whitespace",
								parameter: "trace_id",
							}),
						),
				}),
			)

			const output = buildTraceOverview({
				traceId: trace_id,
				serviceCount: result.serviceCount,
				spanCount: result.spanCount,
				rootDurationMs: result.rootDurationMs,
				spans: result.spans,
				logs: result.logs,
				...(result.logsTruncated === true ? { logsTruncated: true } : undefined),
				budget: max_spans,
				options,
				...Option.match(Option.fromUndefinedOr(timestamp), {
					onNone: () => undefined,
					onSome: (timestamp) => ({ timestamp }),
				}),
				...Option.match(Option.fromUndefinedOr(result.scanned), {
					onNone: () => undefined,
					onSome: (scanned) => ({ scanned }),
				}),
				capped: result.truncated,
				...(result.totalSpanCount === undefined || !result.truncated
					? undefined
					: { storedSpanCount: result.totalSpanCount }),
				...Option.match(Option.fromUndefinedOr(result.signalsRead), {
					onNone: () => undefined,
					onSome: (signalsRead) => ({ signalsRead }),
				}),
				...(result.keptHintWindow === true ? { keptHintWindow: true } : undefined),
				...(result.boundsUnchecked === true ? { boundsUnchecked: true } : undefined),
			})

			yield* Effect.annotateCurrentSpan({
				"result.rowCount": result.spanCount,
				"result.renderedSpanCount": output.renderedSpanCount ?? 0,
				"result.errorsOnly": options.errorsOnly,
			})
			return output
		}),
		render: renderTraceOverview,
	})
}
