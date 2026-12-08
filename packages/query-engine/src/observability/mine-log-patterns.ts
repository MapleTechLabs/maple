import { Effect } from "effect"
import {
	clusterLogPatterns,
	type ClusterableLogRow,
	incrementCount,
	LOG_TEMPLATE_MASKS,
	makeLogTemplateMiner,
	mapToObject,
} from "@maple/query-client/log-patterns"
import { WarehouseExecutor } from "./WarehouseExecutor"
import type { MineLogPatternsInput } from "./types"

export {
	clusterLogPatterns,
	type ClusterableLogRow,
	incrementCount,
	LOG_TEMPLATE_MASKS,
	makeLogTemplateMiner,
	mapToObject,
}

const DEFAULT_SAMPLE_SIZE = 10_000
const DEFAULT_LIMIT = 50

/**
 * Cluster log messages into Drain templates and return a ranked summary.
 *
 * Performance note: this samples up to `sampleSize` recent logs from the
 * configured time range / filters and feeds each body through the Drain
 * algorithm in-process. Memory is O(sample), not O(matched). Pair with a
 * narrow time range and selective filters for large data sets.
 */
export const mineLogPatterns = Effect.fn("Observability.mineLogPatterns")(function* (
	input: MineLogPatternsInput,
) {
	const executor = yield* WarehouseExecutor
	const sampleSize = input.sampleSize ?? DEFAULT_SAMPLE_SIZE
	const limit = input.limit ?? DEFAULT_LIMIT

	const optionalParams: Record<string, unknown> = {
		...(input.service && { service: input.service }),
		...(input.severity && { severity: input.severity }),
		...(input.search && { search: input.search }),
		...(input.traceId && { trace_id: input.traceId }),
	} satisfies Record<string, unknown>

	const result = yield* executor.query(
		"list_log_pattern_samples",
		{
			start_time: input.timeRange.startTime,
			end_time: input.timeRange.endTime,
			limit: sampleSize,
			...optionalParams,
		},
		{ profile: "list" },
	)

	const { patterns, clusterCount } = clusterLogPatterns(result.data, limit)

	yield* Effect.annotateCurrentSpan("result.sampledCount", result.data.length)
	yield* Effect.annotateCurrentSpan("result.clusterCount", clusterCount)

	return {
		timeRange: input.timeRange,
		sampleSize,
		totalSampled: result.data.length,
		patterns,
	}
})
