import { Number as Num, Clock, DateTime, Effect, Option } from "effect"
import * as CH from "../ch"
import { WarehouseExecutor } from "./WarehouseExecutor"
import { TRACE_LOOKUP_MAX_HOURS, locateTrace } from "./locate-trace"
import { isMissingSpanFidelityColumns } from "../capabilities"

import { formatWarehouseDateTime, formatWarehouseDateTimeMs } from "../datetime"
import { parseProjectedAttributes, parseSpanDetailFields, type SpanDetailFields } from "@maple/query-client"

const DEFAULT_RANGE_HOURS = 1

const FIDELITY_FALLBACK_WARNING =
	"traces predates its flags and dropped-count columns on this cluster; the span reads them as unknown. Apply ClickHouse schema to restore them."

export interface SpanDetailInput {
	readonly traceId: string
	readonly spanId: string
	/**
	 * Approximate timestamp of the span. The point lookup is O(log N) on the
	 * `(OrgId, TraceId, SpanId)` sort key even without it, but passing it lets
	 * ClickHouse prune partitions to a window around the span.
	 */
	readonly timestampHint?: Date | undefined
	/** Half-width of the time window when `timestampHint` is set. Defaults to 1h. */
	readonly rangeHours?: number
	/**
	 * How far back `trace_index` is searched when there is no hint: the org's traces
	 * read horizon where the caller knows it, else the longest retention (730 days).
	 */
	readonly lookbackHours?: number
}

/**
 * One span's stored detail. The `SpanDetailFields` (events, links, scope, trace state,
 * sample rate, resource schema URL, flags and dropped counts) are present when `found`.
 * Flags and dropped counts are `null` where the row or the warehouse predates their columns.
 */
export interface SpanDetailResult extends Partial<SpanDetailFields> {
	readonly found: boolean
	readonly traceId: string
	readonly spanId: string
	/** Full span attribute map (not the trimmed set the trace tree renders). */
	readonly spanAttributes: Record<string, string>
	readonly resourceAttributes: Record<string, string>
	/** The rest of the span row, present when `found`. */
	readonly span?: SpanDetailSpan
	/** True when the hinted window missed and the lookup was retried unbounded. */
	readonly widened?: boolean
}

export interface SpanDetailSpan {
	/** Display name: an HTTP span's bare method gains its route, as in `inspectTrace`. */
	readonly spanName: string
	/** The stored SpanName, when the display name rewrote it. */
	readonly rawSpanName?: string
	readonly serviceName: string
	readonly spanKind: string
	readonly durationMs: number
	/** UTC, `YYYY-MM-DD HH:MM:SS.mmm`. */
	readonly startTime: string
	readonly statusCode: string
	readonly statusMessage: string
}

/** Slack around the located trace bounds: span starts are rounded to the second in the window. */
const PROBE_PAD_MS = 1_000

const probedTraceRange = Effect.fnUntraced(function* (traceId: string, lookbackHours: number) {
	const nowMs = yield* Clock.currentTimeMillis
	const oldestMs = Num.subtract(
		nowMs,
		Num.multiply(Num.multiply(Num.multiply(lookbackHours, 60), 60), 1000),
	)
	const found = yield* locateTrace(traceId, { nowMs, oldestMs })
	switch (found._tag) {
		case "Missing":
			return undefined
		// A tier ran past its budget before the trace was found: read the whole lookback window,
		// so a miss there is a real one, and that read's own budget error surfaces as itself.
		case "Incomplete":
			return {
				startTime: formatWarehouseDateTime(oldestMs),
				endTime: formatWarehouseDateTime(Num.sum(nowMs, PROBE_PAD_MS)),
			}
		case "Found":
			return {
				startTime: formatWarehouseDateTime(Num.subtract(found.bounds.startMs, PROBE_PAD_MS)),
				endTime: formatWarehouseDateTime(Num.sum(found.bounds.endMs, PROBE_PAD_MS)),
			}
	}
})

/**
 * Fetch everything one span stores: the full attribute maps, its events and links, scope
 * and sampling. Complements `inspectTrace`, whose tree view intentionally projects only a
 * trimmed set of attributes per span.
 */
export const spanDetail = Effect.fn("Observability.spanDetail")(function* (input: SpanDetailInput) {
	const executor = yield* WarehouseExecutor
	yield* Effect.annotateCurrentSpan({
		orgId: executor.orgId,
		"maple.trace.id": input.traceId,
		"maple.span.id": input.spanId,
	})

	const hintedRange = input.timestampHint
		? (() => {
				const halfWidthMs = Num.multiply(
					Num.multiply(Num.multiply(input.rangeHours ?? DEFAULT_RANGE_HOURS, 60), 60),
					1000,
				)
				return {
					startTime: formatWarehouseDateTime(
						Num.subtract(input.timestampHint.getTime(), halfWidthMs),
					),
					endTime: formatWarehouseDateTime(Num.sum(input.timestampHint.getTime(), halfWidthMs)),
				}
			})()
		: undefined
	// Without a hint, the trace's own bounds from `trace_index`, newest days first: an unbounded
	// probe seeks every retained partition and ran past its 5s limit on large orgs.
	const probed = hintedRange === undefined
	const range =
		hintedRange ?? (yield* probedTraceRange(input.traceId, input.lookbackHours ?? TRACE_LOOKUP_MAX_HOURS))
	yield* Effect.annotateCurrentSpan("maple.query.trace_probed", probed)
	if (range === undefined) {
		return {
			found: false,
			traceId: input.traceId,
			spanId: input.spanId,
			spanAttributes: {},
			resourceAttributes: {},
		} satisfies SpanDetailResult
	}

	const read = (bounded: boolean, fidelity: boolean) =>
		executor.compiledQueryFirst(
			CH.compile(
				CH.spanDetailQuery({
					traceId: input.traceId,
					spanId: input.spanId,
					narrowByTime: bounded,
					fidelity,
				}),
				bounded
					? { orgId: executor.orgId, startTime: range.startTime, endTime: range.endTime }
					: { orgId: executor.orgId },
			),
			{ profile: "discovery", context: "spanDetail" },
		)
	// A cluster below migration 0085 has no flags or dropped counts: the same span without them.
	const lookup = (bounded: boolean) =>
		read(bounded, true).pipe(
			Effect.catchIf(isMissingSpanFidelityColumns, () =>
				Effect.gen(function* () {
					yield* Effect.logWarning(FIDELITY_FALLBACK_WARNING).pipe(
						Effect.annotateLogs({ orgId: executor.orgId }),
					)
					yield* Effect.annotateCurrentSpan("query.rollup.fallback", true)
					return yield* read(bounded, false)
				}),
			),
		)
	const firstRow = yield* lookup(true)
	// A wrong hint should not hide the span: retry once unbounded. Probed bounds are the trace's own.
	const widened = Option.isNone(firstRow) && !probed
	const maybeRow = widened ? yield* lookup(false) : firstRow
	yield* Effect.annotateCurrentSpan("maple.query.widened", widened)

	if (Option.isNone(maybeRow)) {
		return {
			found: false,
			traceId: input.traceId,
			spanId: input.spanId,
			spanAttributes: {},
			resourceAttributes: {},
			widened,
		} satisfies SpanDetailResult
	}

	const row = maybeRow.value
	const spanAttributes = parseProjectedAttributes(row.spanAttributes)
	const resourceAttributes = parseProjectedAttributes(row.resourceAttributes)
	const detail = parseSpanDetailFields(row)
	return {
		found: true,
		traceId: row.traceId,
		spanId: row.spanId,
		spanAttributes,
		resourceAttributes,
		span: {
			spanName: row.spanName,
			...(row.rawSpanName !== row.spanName ? { rawSpanName: row.rawSpanName } : undefined),
			serviceName: row.serviceName,
			spanKind: row.spanKind,
			durationMs: row.durationMs,
			startTime: formatWarehouseDateTimeMs(DateTime.toEpochMillis(row.startTime)),
			statusCode: row.statusCode,
			statusMessage: row.statusMessage,
		},
		// The same row carries them, so the read stays one point lookup.
		events: detail.events,
		links: detail.links,
		scope: detail.scope,
		traceState: detail.traceState,
		sampleRate: detail.sampleRate,
		resourceSchemaUrl: detail.resourceSchemaUrl,
		flags: detail.flags,
		droppedAttributesCount: detail.droppedAttributesCount,
		droppedEventsCount: detail.droppedEventsCount,
		droppedLinksCount: detail.droppedLinksCount,
		widened,
	} satisfies SpanDetailResult
})
