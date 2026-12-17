import { Array as Arr, Clock, DateTime, Effect, Number as Num } from "effect"
import * as CH from "../ch"
import { formatWarehouseDateTime, formatWarehouseDateTimeMs } from "../datetime"
import { WarehouseExecutor } from "./WarehouseExecutor"
import { TRACE_LOOKUP_MAX_HOURS } from "./locate-trace"
import { safeUInt } from "./sql-utils"
import type { TimeRange } from "./types"

const DEFAULT_LIMIT = 50
const MAX_LIMIT = 500
const HOUR_MS = Num.multiply(Num.multiply(60, 60), 1000)

export interface LinkedFromInput {
	/** The trace the links point at. */
	readonly traceId: string
	/** Only links that point at this span of it. */
	readonly spanId?: string | undefined
	/** Bounds the linking spans' start. Without it the lookup reaches `lookbackHours` back from now. */
	readonly timeRange?: TimeRange | undefined
	/** The org's traces read horizon where the caller knows it, else the longest retention. */
	readonly lookbackHours?: number | undefined
	/** At most this many linking spans, newest first. Defaults to 50, capped at 500. */
	readonly limit?: number | undefined
}

/** A span in another (or the same) trace whose link points at the asked trace. */
export interface LinkingSpan {
	readonly traceId: string
	readonly spanId: string
	readonly serviceName: string
	readonly spanName: string
	readonly spanKind: string
	/** UTC, `YYYY-MM-DD HH:MM:SS.mmm`: when the linking span started. */
	readonly timestamp: string
	/** The span of the asked trace the link names, or null when the link names only the trace. */
	readonly linkedSpanId: string | null
}

export interface LinkedFromResult {
	readonly traceId: string
	/** The span the lookup was narrowed to, or null for the whole trace. */
	readonly spanId: string | null
	readonly links: ReadonlyArray<LinkingSpan>
	/** More linking spans exist than `limit` returned. */
	readonly truncated: boolean
}

/**
 * Which spans link TO a trace (optionally to one span of it): the reverse of the links a span
 * detail read returns. One seek of `span_links`; links stored before that table existed are
 * not in it, and a span contributes at most its first 128 links.
 */
export const linkedFrom = Effect.fn("Observability.linkedFrom")(function* (input: LinkedFromInput) {
	const executor = yield* WarehouseExecutor
	yield* Effect.annotateCurrentSpan({ orgId: executor.orgId, "maple.trace.id": input.traceId })
	const limit = safeUInt(input.limit, DEFAULT_LIMIT, MAX_LIMIT)
	const nowMs = yield* Clock.currentTimeMillis
	const range = input.timeRange ?? {
		startTime: formatWarehouseDateTime(
			Num.subtract(nowMs, Num.multiply(input.lookbackHours ?? TRACE_LOOKUP_MAX_HOURS, HOUR_MS)),
		),
		// Slack past now: a linking span can be stamped by a clock that runs ahead.
		endTime: formatWarehouseDateTime(Num.sum(nowMs, HOUR_MS)),
	}
	// One past the limit, so a full page can say whether more exist.
	const rows = yield* executor.compiledQuery(
		CH.compile(
			CH.spanLinkedFromQuery({
				traceId: input.traceId,
				spanId: input.spanId,
				limit: Num.increment(limit),
			}),
			{ orgId: executor.orgId, startTime: range.startTime, endTime: range.endTime },
		),
		{ profile: "discovery", context: "linkedFrom" },
	)
	return {
		traceId: input.traceId,
		spanId: input.spanId ?? null,
		links: Arr.map(Arr.take(rows, limit), (row): LinkingSpan => ({
			traceId: row.traceId,
			spanId: row.spanId,
			serviceName: row.serviceName,
			spanName: row.spanName,
			spanKind: row.spanKind,
			timestamp: formatWarehouseDateTimeMs(DateTime.toEpochMillis(row.timestamp)),
			linkedSpanId: row.linkedSpanId === "" ? null : row.linkedSpanId,
		})),
		truncated: rows.length > limit,
	} satisfies LinkedFromResult
})
