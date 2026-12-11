import { Array as Arr, Effect, Option, pipe, Schema, String as Str } from "effect"
import { TraceId } from "@maple/primitives"
import { WarehouseExecutor } from "./WarehouseExecutor"
import type { FindSlowTracesInput, FindSlowTracesOutput, SpanResult } from "./types"
import { safeUInt } from "./sql-utils"

const MAX_LIMIT = 1000
const decodeTraceId = Schema.decodeUnknownOption(TraceId)

/**
 * Returns the slowest root spans in a time range, ordered by Duration DESC at
 * the database via the `slow_traces` pipe. Previously this fetched 500 rows
 * from the `list_traces` pipe (sorted by recency) and sorted them in JS, which
 * both over-fetched and returned the wrong page when the actual slowest traces
 * were older than the 500 most-recent.
 *
 * Routing through a named pipe (rather than building raw SQL here) lets the
 * same code run unchanged against both local chDB and the remote warehouse —
 * the executor decides where the compiled SQL runs.
 */
export const findSlowTraces = Effect.fn("Observability.findSlowTraces")(function* (
	input: FindSlowTracesInput,
) {
	const executor = yield* WarehouseExecutor
	const limit = safeUInt(input.limit, 10, MAX_LIMIT)

	yield* Effect.annotateCurrentSpan("maple.query.service", input.service ?? "all")

	// The list and its percentiles read the same traces.
	const shared = {
		...(input.service && { service: input.service }),
		...(input.environment && { deployment_env: input.environment }),
		...(input.spanKind && { span_kind: input.spanKind }),
		...(input.statusCode && { status_code: input.statusCode }),
	}
	const [slowResult, statsResult] = yield* Effect.all(
		[
			executor.query(
				"slow_traces",
				{
					start_time: input.timeRange.startTime,
					end_time: input.timeRange.endTime,
					...shared,
					limit,
				},
				{ profile: "list" },
			),
			executor.query(
				"traces_duration_stats",
				{
					start_time: input.timeRange.startTime,
					end_time: input.timeRange.endTime,
					...shared,
				},
				{ profile: "aggregation" },
			),
		],
		{ concurrency: "unbounded" },
	)

	const rows = slowResult.data

	const traces: ReadonlyArray<SpanResult> = pipe(
		rows,
		Arr.map((r) =>
			Option.map(decodeTraceId(Str.trim(r.traceId)), (traceId): SpanResult => ({
				traceId,
				spanId: null,
				spanName: r.spanName,
				serviceName: r.serviceName,
				durationMs: r.durationMs,
				statusCode: r.statusCode,
				statusMessage: "",
				attributes: {},
				resourceAttributes: {},
				timestamp: r.timestamp,
			})),
		),
		Arr.getSomes,
	)

	const rawStats = rows.length > 0 ? statsResult.data[0] : undefined

	return {
		timeRange: input.timeRange,
		stats: rawStats
			? {
					p50Ms: rawStats.p50DurationMs,
					p95Ms: rawStats.p95DurationMs,
					minMs: rawStats.minDurationMs,
					maxMs: rawStats.maxDurationMs,
				}
			: null,
		traces,
	} satisfies FindSlowTracesOutput
})
