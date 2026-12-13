/**
 * Choosing the bucket width and the windows a query set actually executes over.
 *
 * Pure. The empty-range fallback lives here rather than in the runner because it
 * is a *policy* — see `EmptyRangeFallbackStrategy` below for why it is opt-in.
 */

import type { QuerySpec } from "@maple/domain/query-engine"
import {
	computeBucketSecondsForRange,
	computeBucketSecondsForWidthRange,
	formatWarehouseDateTime,
	parseWarehouseDateTime,
} from "../datetime"
import { Number as Num, Array as Arr } from "effect"

export interface ExecutionWindow {
	readonly startTime: string
	readonly endTime: string
	readonly kind: "primary" | "fallback"
}

/**
 * Widen the window and retry when the requested range came back empty.
 *
 * OPT-IN, and off unless a caller asks — which matches what already happens:
 * every dashboard tile passes `enableEmptyRangeFallback: false`, so only the
 * query-builder lab and the metric detail page ever use it. Those are explore
 * surfaces, where "show me the most recent data that exists" is the useful
 * answer to an empty window.
 *
 * It must never reach alert evaluation. An alert's window IS its semantics:
 * silently evaluating 24h because the last 5 minutes were empty would breach or
 * clear on data outside the rule's window, would break `minimumSampleCount`
 * (which counts samples in the rule window), and would make
 * `noDataBehavior: "zero"` unreachable — "the window is empty" is exactly the
 * signal a throughput-drop alert exists to catch. That is enforced structurally:
 * nothing on the alert path takes this type.
 */
export interface EmptyRangeFallbackStrategy {
	readonly enabled: boolean
	readonly windowSeconds: ReadonlyArray<number>
	readonly maxRangeSeconds: number
}

/** No widening: what every dashboard tile already asks for. */
export const NO_EMPTY_RANGE_FALLBACK: EmptyRangeFallbackStrategy = {
	enabled: false,
	windowSeconds: [],
	maxRangeSeconds: 0,
}

/** The 24h → 7d → 31d ladder the explore surfaces use. */
export const LAB_EMPTY_RANGE_STRATEGY: EmptyRangeFallbackStrategy = {
	enabled: true,
	windowSeconds: [
		Num.multiply(Num.multiply(24, 60), 60),
		Num.multiply(Num.multiply(Num.multiply(7, 24), 60), 60),
		Num.multiply(Num.multiply(Num.multiply(31, 24), 60), 60),
	],
	maxRangeSeconds: Num.multiply(Num.multiply(Num.multiply(31, 24), 60), 60),
}

/** Normalize a partially-specified strategy: drop non-positive rungs, sort, dedupe. */
export function resolveFallbackStrategy(
	input:
		| {
				readonly enabled?: boolean
				readonly windowSeconds?: ReadonlyArray<number>
				readonly maxRangeSeconds?: number
		  }
		| undefined,
	base: EmptyRangeFallbackStrategy = LAB_EMPTY_RANGE_STRATEGY,
): EmptyRangeFallbackStrategy {
	const uniqueWindows = new Set(
		Arr.filter(
			input?.windowSeconds ?? base.windowSeconds,
			(seconds) => Number.isFinite(seconds) && seconds > 0,
		),
	)

	return {
		enabled: input?.enabled ?? base.enabled,
		windowSeconds: Array.from(uniqueWindows).sort((left, right) => Num.subtract(left, right)),
		maxRangeSeconds: input?.maxRangeSeconds ?? base.maxRangeSeconds,
	}
}

/**
 * How an unset `bucketSeconds` is filled in.
 *
 * `maxDataPoints` switches to the width model (Grafana's `$__interval`: the
 * range divided by how many points the caller can show, i.e. its pixel width).
 * Dashboard widgets send it because they know their tile width; every other
 * caller omits it and keeps the fixed 100-point `chart` policy.
 */
export interface BucketResolutionOptions {
	readonly maxDataPoints?: number
}

const autoBucketSeconds = (startTime: string, endTime: string, options?: BucketResolutionOptions): number =>
	options?.maxDataPoints === undefined
		? computeBucketSecondsForRange(startTime, endTime, "chart")
		: computeBucketSecondsForWidthRange(startTime, endTime, { maxDataPoints: options.maxDataPoints })

/** Fill in `bucketSeconds` from the range when the lowering left it unset. */
export function resolveTimeseriesBucketSpec(
	spec: QuerySpec,
	startTime: string,
	endTime: string,
	options?: BucketResolutionOptions,
): QuerySpec {
	if (spec.kind !== "timeseries" || (spec.bucketSeconds ?? 0) !== 0) {
		return spec
	}

	return {
		...spec,
		bucketSeconds: autoBucketSeconds(startTime, endTime, options),
	} satisfies QuerySpec
}

/**
 * The spec for one execution window.
 *
 * A fallback window is wider than the primary, so it takes the COARSER of the
 * two bucket widths — reusing the primary's width over a 31-day window would ask
 * for tens of thousands of points.
 */
export function resolveExecutionSpecForWindow(
	spec: QuerySpec,
	window: ExecutionWindow,
	options?: BucketResolutionOptions,
): QuerySpec {
	const resolved = resolveTimeseriesBucketSpec(spec, window.startTime, window.endTime, options)
	if (resolved.kind !== "timeseries") {
		return resolved
	}

	if (window.kind !== "fallback") {
		return resolved
	}

	const windowAutoBucketSeconds = autoBucketSeconds(window.startTime, window.endTime, options)
	const selectedBucketSeconds = Num.ReducerMax.combine(
		resolved.bucketSeconds ?? windowAutoBucketSeconds,
		windowAutoBucketSeconds,
	)
	return {
		...resolved,
		bucketSeconds: selectedBucketSeconds,
	}
}

/**
 * The ordered windows to try: the requested one, then progressively wider ones
 * if the strategy allows. Always at least the primary.
 */
export function buildExecutionWindows(
	startTime: string,
	endTime: string,
	strategy: EmptyRangeFallbackStrategy,
	allowFallback: boolean,
): ExecutionWindow[] {
	const startMs = parseWarehouseDateTime(startTime)
	const endMs = parseWarehouseDateTime(endTime)
	if (Number.isNaN(startMs) || Number.isNaN(endMs) || endMs <= startMs) {
		return [{ startTime, endTime, kind: "primary" }]
	}

	const rangeSeconds = Num.ReducerMax.combine(Num.divideUnsafe(Num.subtract(endMs, startMs), 1000), 1)
	const windows: ExecutionWindow[] = [{ startTime, endTime, kind: "primary" }]

	if (!allowFallback || !strategy.enabled) {
		return windows
	}

	const seen = new Set([`${startTime}|${endTime}`])
	for (const seconds of strategy.windowSeconds) {
		// Only ever widen, and never past the ceiling.
		if (seconds <= rangeSeconds || seconds > strategy.maxRangeSeconds) {
			continue
		}

		const windowStartMs = Num.subtract(endMs, Num.multiply(seconds, 1000))
		const nextStart = formatWarehouseDateTime(windowStartMs)
		const nextEnd = formatWarehouseDateTime(endMs)
		const key = `${nextStart}|${nextEnd}`

		if (seen.has(key)) {
			continue
		}

		seen.add(key)
		windows.push({
			startTime: nextStart,
			endTime: nextEnd,
			kind: "fallback",
		})
	}

	return windows
}
