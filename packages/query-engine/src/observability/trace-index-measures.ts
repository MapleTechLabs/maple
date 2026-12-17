import { Array as Arr, Effect, Record as Rec } from "effect"
import * as CH from "../ch"
import { WarehouseExecutor } from "./WarehouseExecutor"
import type { TimeRange } from "./types"

export interface TraceIndexMeasuresInput {
	/** The traces of one page; duplicates are read once. */
	readonly traceIds: ReadonlyArray<string>
	/** The window the page was read in. Index rows within an hour of it are summed. */
	readonly timeRange: TimeRange
}

/** What the trace index knows about one trace without reading its spans. */
export interface TraceIndexMeasure {
	/** Spans stored for the trace within an hour of the window. */
	readonly spanCount: number
	/** No root span is stored for the trace within an hour of the window; one further out is not seen. */
	readonly rootless: boolean
}

/**
 * Span count and root state of a page of traces, by trace id: one key seek of `trace_index`.
 * A trace with an index row from before the measures existed is left out, not reported as 0.
 */
export const traceIndexMeasures = Effect.fn("Observability.traceIndexMeasures")(function* (
	input: TraceIndexMeasuresInput,
) {
	const executor = yield* WarehouseExecutor
	const traceIds = Arr.dedupe(input.traceIds)
	yield* Effect.annotateCurrentSpan({ orgId: executor.orgId, "maple.query.trace_ids": traceIds.length })
	const none: Record<string, TraceIndexMeasure> = {}
	if (traceIds.length === 0) return none
	const rows = yield* executor.compiledQuery(
		CH.compile(CH.traceIndexMeasuresQuery({ traceIds }), {
			orgId: executor.orgId,
			startTime: input.timeRange.startTime,
			endTime: input.timeRange.endTime,
		}),
		{ profile: "discovery", context: "traceIndexMeasures" },
	)
	return Rec.fromEntries(
		Arr.map(
			Arr.filter(rows, (row) => row.counted === 1),
			(row): readonly [string, TraceIndexMeasure] => [
				row.traceId,
				{ spanCount: row.spanCount, rootless: row.hasRoot === 0 },
			],
		),
	)
})
