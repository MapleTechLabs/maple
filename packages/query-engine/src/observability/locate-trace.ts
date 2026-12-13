import { Number as Num, Array as Arr, DateTime, Effect, Option } from "effect"
import { MAX_RETENTION_DAYS } from "@maple/domain/retention"
import * as CH from "../ch"
import { formatWarehouseDateTime } from "../datetime"
import { WarehouseExecutor, type WarehouseExecutorError } from "./WarehouseExecutor"

const HOUR_MS = Num.multiply(Num.multiply(60, 60), 1000)

/**
 * How far back a trace lookup reaches when its caller does not know the org's traces read
 * horizon: the longest any source can keep traces. A miss costs one probe per tier.
 */
export const TRACE_LOOKUP_MAX_HOURS = Num.multiply(MAX_RETENTION_DAYS, 24)

/**
 * Probe tier edges, newest first: most lookups land in the last day or week, and no older tier
 * spans more than about a year, so a miss is several bounded probes rather than one ~2-year scan.
 */
const PROBE_TIER_HOURS = [
	24,
	Num.multiply(7, 24),
	Num.multiply(30, 24),
	Num.multiply(90, 24),
	Num.multiply(365, 24),
] as const

const DAY_MS = Num.multiply(24, HOUR_MS)

export interface ProbeWindow {
	readonly startMs: number
	/** Exclusive; `undefined` leaves the newest window open-ended. */
	readonly endMs: number | undefined
}

/**
 * Non-overlapping probe windows from now (open-ended) back to `oldestMs`, so a recent
 * trace costs a few partitions and a miss a probe per tier.
 */
export const traceProbeWindows = (opts: {
	readonly nowMs: number
	readonly oldestMs: number
}): ReadonlyArray<ProbeWindow> => {
	const starts = [
		...Arr.filter(
			Arr.map(PROBE_TIER_HOURS, (hours) => Num.subtract(opts.nowMs, Num.multiply(hours, HOUR_MS))),
			(edge) => edge > opts.oldestMs,
		),
		opts.oldestMs,
	]
	return Arr.map(starts, (startMs, index) => ({
		startMs,
		endMs: index === 0 ? undefined : starts[Num.decrement(index)],
	}))
}

/** The first and last span start of a trace, from `trace_index`. */
export interface TraceBounds {
	readonly startMs: number
	readonly endMs: number
}

const probeWindow = Effect.fnUntraced(function* (traceId: string, window: ProbeWindow) {
	const executor = yield* WarehouseExecutor
	const row = yield* executor.compiledQueryFirst(
		window.endMs === undefined
			? CH.compile(CH.recentTraceTimeProbeQuery({ traceId }), {
					orgId: executor.orgId,
					startTime: formatWarehouseDateTime(window.startMs),
				})
			: CH.compile(CH.recentTraceTimeProbeQuery({ traceId, endBounded: true }), {
					orgId: executor.orgId,
					startTime: formatWarehouseDateTime(window.startMs),
					endTime: formatWarehouseDateTime(window.endMs),
				}),
		{ profile: "discovery", context: "traceLocateProbe" },
	)
	return Option.map(row, (r): TraceBounds => ({
		startMs: DateTime.toEpochMillis(r.timestamp),
		endMs: DateTime.toEpochMillis(r.endTimestamp),
	}))
})

/** A probe past its `discovery` budget: the lookup ends incomplete instead of failing. */
const OVER_BUDGET = "over-budget" as const

/** `probeWindow`, with a probe that exceeded its time or memory budget reported as `OVER_BUDGET`. */
const probeWithinBudget = (traceId: string, window: ProbeWindow) =>
	probeWindow(traceId, window).pipe(
		Effect.catchTag("@maple/http/errors/WarehouseQuotaExceededError", (error) =>
			Effect.as(
				Effect.annotateCurrentSpan({
					"maple.query.probe_over_budget": true,
					"maple.query.probe_budget_setting": error.setting,
				}),
				OVER_BUDGET,
			),
		),
	)

/**
 * The trace's bounds among the index rows inside `window` alone: one probe, pruned to the
 * window's days. `checked` is false when the probe ran past its budget: the bounds are then unknown,
 * not absent.
 */
export const traceBoundsWithin = (
	traceId: string,
	window: { readonly startMs: number; readonly endMs: number },
) =>
	Effect.map(probeWithinBudget(traceId, window), (hit) =>
		hit === OVER_BUDGET
			? { bounds: Option.none<TraceBounds>(), checked: false }
			: { bounds: hit, checked: true },
	)

const merge = (newer: TraceBounds, older: TraceBounds): TraceBounds => ({
	startMs: Num.ReducerMin.combine(older.startMs, newer.startMs),
	endMs: Num.ReducerMax.combine(older.endMs, newer.endMs),
})

/**
 * Rows wholly before a tier are not seen, so a trace may start earlier: walk back one
 * pruned day at a time while the day below still holds rows of the trace (a span gap of
 * up to a day is bridged), down to `oldestMs`. A probe past its budget leaves the start
 * unknown, so the bounds then reach back to `oldestMs`: a read inside them may be slower,
 * but never misses a span in an unprobed older day.
 */
const extendBack = (
	traceId: string,
	bounds: TraceBounds,
	edgeMs: number,
	oldestMs: number,
): Effect.Effect<TraceBounds, WarehouseExecutorError, WarehouseExecutor> => {
	if (edgeMs <= oldestMs) return Effect.succeed(bounds)
	const below = { startMs: Num.ReducerMax.combine(oldestMs, Num.subtract(edgeMs, DAY_MS)), endMs: edgeMs }
	return probeWithinBudget(traceId, below).pipe(
		Effect.flatMap((hit) =>
			hit === OVER_BUDGET
				? Effect.as(Effect.annotateCurrentSpan("maple.query.trace_start_unbounded", true), {
						...bounds,
						startMs: oldestMs,
					})
				: Option.match(hit, {
						onNone: () => Effect.succeed(bounds),
						onSome: (older) => extendBack(traceId, merge(bounds, older), below.startMs, oldestMs),
					}),
		),
	)
}

/** `extendBack` mirrored: forward past a window's newest edge, a day at a time, up to `newestMs`. */
const extendForward = (
	traceId: string,
	bounds: TraceBounds,
	edgeMs: number,
	newestMs: number,
): Effect.Effect<TraceBounds, WarehouseExecutorError, WarehouseExecutor> => {
	if (edgeMs >= newestMs) return Effect.succeed(bounds)
	const above = { startMs: edgeMs, endMs: Num.ReducerMin.combine(newestMs, Num.sum(edgeMs, DAY_MS)) }
	return probeWithinBudget(traceId, above).pipe(
		Effect.flatMap((hit) =>
			hit === OVER_BUDGET
				? Effect.as(Effect.annotateCurrentSpan("maple.query.trace_end_unbounded", true), {
						...bounds,
						endMs: newestMs,
					})
				: Option.match(hit, {
						onNone: () => Effect.succeed(bounds),
						onSome: (newer) =>
							extendForward(traceId, merge(newer, bounds), above.endMs, newestMs),
					}),
		),
	)
}

type Span = { readonly startMs: number; readonly endMs: number }

/**
 * Bounds `seen` inside `window`, completed past it: on a side where the trace has rows outside
 * `inner` it may run past `window` too, so that side is walked on a day at a time, as a lookup
 * with no hint walks back. A trace inside `inner` costs no probe.
 */
export const completeTraceBounds = Effect.fnUntraced(function* (
	traceId: string,
	seen: TraceBounds,
	inner: Span,
	window: Span,
	limits: { readonly oldestMs: number; readonly newestMs: number },
) {
	const back =
		seen.startMs < inner.startMs
			? yield* extendBack(traceId, seen, window.startMs, limits.oldestMs)
			: seen
	return back.endMs > inner.endMs
		? yield* extendForward(traceId, back, window.endMs, limits.newestMs)
		: back
})

/**
 * Where a lookup ended: the trace's bounds, a confirmed miss (every tier probed empty), or
 * incomplete, when a tier probe ran past its budget before the trace was found. Incomplete is
 * never a miss: the caller reads the whole lookback window instead.
 */
export type TraceLocation =
	| { readonly _tag: "Found"; readonly bounds: TraceBounds }
	| { readonly _tag: "Missing" }
	| { readonly _tag: "Incomplete" }

const MISSING: TraceLocation = { _tag: "Missing" }
const INCOMPLETE: TraceLocation = { _tag: "Incomplete" }

const probeTiers = (
	traceId: string,
	windows: ReadonlyArray<ProbeWindow>,
	oldestMs: number,
): Effect.Effect<TraceLocation, WarehouseExecutorError, WarehouseExecutor> => {
	const [head, ...rest] = windows
	if (head === undefined) return Effect.succeed(MISSING)
	// Over budget, the older (wider) tiers would be too: stop probing, but report no miss.
	return probeWithinBudget(traceId, head).pipe(
		Effect.flatMap((hit) =>
			hit === OVER_BUDGET
				? Effect.succeed(INCOMPLETE)
				: Option.match(hit, {
						onNone: () => probeTiers(traceId, rest, oldestMs),
						onSome: (bounds) =>
							Effect.map(
								extendBack(traceId, bounds, head.startMs, oldestMs),
								(found): TraceLocation => ({ _tag: "Found", bounds: found }),
							),
					}),
		),
	)
}

/**
 * Where a trace's spans are, from `trace_index` (written with the spans, so a trace it
 * does not hold is not stored). Tiers newest first, each pruned to its own days, stopping at
 * the first that holds the trace. A tier probe past its budget ends the lookup as incomplete;
 * one past it while walking back from a found trace widens its start to `oldestMs`.
 */
export const locateTrace = Effect.fn("Observability.locateTrace")(function* (
	traceId: string,
	opts: { readonly nowMs: number; readonly oldestMs: number },
) {
	const windows = traceProbeWindows(opts)
	const found = yield* probeTiers(traceId, windows, opts.oldestMs)
	yield* Effect.annotateCurrentSpan({
		"maple.query.probe_tiers": windows.length,
		"maple.query.trace_located": found._tag === "Found",
		"maple.query.trace_locate_incomplete": found._tag === "Incomplete",
	})
	return found
})
