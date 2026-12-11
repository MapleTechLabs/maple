import { TraceId } from "@maple/domain"
import * as CH from "@maple/query-engine/ch"
import { LOCAL_ORG_ID } from "@maple/query-engine/local"
import type { TraceData } from "@maple/views/traces/trace-data"
import { buildTraceDetail } from "@maple/ui/lib/span-tree"
import { DateTime, Effect, Option, Schema, Array as Arr } from "effect"
import { queryFirstRow, queryRows } from "./local-query"

// The trace detail query (the span panel reads through `TraceSource`), and the log
// sheet's trace timeline (`LogSource.traceSpans`).

const decodeTraceId = Schema.decodeUnknownOption(TraceId)

/**
 * The full span hierarchy, shaped like the trace views read it; none for a trace with no spans.
 * `narrowByTime` stays off: the trace-id lookup is cheaper than threading time bounds. One
 * sentinel row past the cap tells a truncated trace, whose stored spans are then counted.
 */
export const fetchTrace = (traceId: string, apiBase: string) =>
	Effect.gen(function* () {
		const read = yield* queryRows(
			CH.compile(CH.spanHierarchyQuery({ traceId }), { orgId: LOCAL_ORG_ID }),
			apiBase,
		)
		const truncated = read.length > CH.SPAN_HIERARCHY_MAX_SPANS
		const rows = Arr.take(read, CH.SPAN_HIERARCHY_MAX_SPANS)
		const detail = buildTraceDetail(
			Arr.map(rows, (row) => ({ ...row, startTime: DateTime.formatIso(row.startTime) })),
		)
		if (detail.spans.length === 0) return Option.none<TraceData>()
		// A whole trace is counted as shown; a failed count of a capped one leaves it unknown.
		const totalSpanCount = truncated
			? yield* queryFirstRow(
					CH.compile(CH.traceSpanCountQuery({ traceId }), { orgId: LOCAL_ORG_ID }),
					apiBase,
				).pipe(
					Effect.map(Option.map((row) => row.spanCount)),
					Effect.tapError((error) => Effect.logWarning("trace span count failed", error)),
					Effect.orElseSucceed(() => Option.none<number>()),
				)
			: Option.some(detail.spans.length)
		return Option.map(decodeTraceId(traceId), (id): TraceData => ({
			traceId: id,
			spans: detail.spans,
			rootSpans: detail.rootSpans,
			totalDurationMs: detail.totalDurationMs,
			traceStartTime: detail.traceStartTime,
			truncated,
			totalSpanCount: Option.getOrUndefined(totalSpanCount),
		}))
	})
