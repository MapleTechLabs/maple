import {
	type EmptyRangeFallbackStrategy,
	LAB_EMPTY_RANGE_STRATEGY,
	resolveFallbackStrategy,
} from "./bucketing"
import { UndefinedOr } from "effect"

/**
 * The empty-range strategy as it travels in widget params —
 * `{ enableEmptyRangeFallback, fallbackWindowSeconds, maxFallbackRangeSeconds }`.
 *
 * The wire names stay as they are: `planWidgetRequest` pins
 * `strategy: { enableEmptyRangeFallback: false }` on every widget fetch, and
 * renaming them would be a behaviour change dressed as a refactor.
 */
export interface WireFallbackStrategy {
	readonly enableEmptyRangeFallback?: boolean | undefined
	readonly fallbackWindowSeconds?: ReadonlyArray<number> | undefined
	readonly maxFallbackRangeSeconds?: number | undefined
}

/**
 * Wire shape → the runner's `EmptyRangeFallbackStrategy`, on top of the lab
 * ladder. Used by the browser's `getQueryBuilderTimeseries` and by the share
 * API's widget resolver, so a query-set widget widens (or, for every dashboard
 * tile, does not) identically on both hosts.
 */
export function fallbackStrategyFromWire(
	strategy: WireFallbackStrategy | undefined,
	base: EmptyRangeFallbackStrategy = LAB_EMPTY_RANGE_STRATEGY,
): EmptyRangeFallbackStrategy {
	return resolveFallbackStrategy(
		{
			...UndefinedOr.map(strategy?.enableEmptyRangeFallback, (enableEmptyRangeFallback) => ({
				enabled: enableEmptyRangeFallback,
			})),
			...UndefinedOr.map(strategy?.fallbackWindowSeconds, (fallbackWindowSeconds) => ({
				windowSeconds: fallbackWindowSeconds,
			})),
			...UndefinedOr.map(strategy?.maxFallbackRangeSeconds, (maxFallbackRangeSeconds) => ({
				maxRangeSeconds: maxFallbackRangeSeconds,
			})),
		},
		base,
	)
}
