import { Array as Arr, Effect } from "effect"
import * as CH from "../ch"
import { WarehouseExecutor } from "./WarehouseExecutor"
import type { TimeRange } from "./types"

export interface TraceGenAiMeasuresInput {
	/** The traces of one page; duplicates are read once. */
	readonly traceIds: ReadonlyArray<string>
	/** The extent of the page's traces. GenAI spans starting within an hour of it are read. */
	readonly timeRange: TimeRange
}

/**
 * Models, tokens and cost of a page of traces, by trace id, from the GenAI span index. A trace
 * with no GenAI span has no entry. The index holds GenAI spans only, so a page without any
 * reads no row.
 */
export const traceGenAiMeasures = Effect.fn("Observability.traceGenAiMeasures")(function* (
	input: TraceGenAiMeasuresInput,
) {
	const executor = yield* WarehouseExecutor
	const traceIds = Arr.dedupe(input.traceIds)
	yield* Effect.annotateCurrentSpan({ orgId: executor.orgId, "maple.query.trace_ids": traceIds.length })
	const none: Record<string, CH.TraceGenAiMeasure> = {}
	if (traceIds.length === 0) return none
	const rows = yield* executor.compiledQuery(
		CH.compile(CH.traceGenAiMeasuresQuery({ traceIds }), {
			orgId: executor.orgId,
			...CH.paddedGenAiWindow(input.timeRange),
		}),
		{ profile: "discovery", context: "traceGenAiMeasures" },
	)
	return CH.toTraceGenAiMeasures(rows)
})
