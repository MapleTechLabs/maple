import {
	type EmptyRangeFallbackStrategy,
	LAB_EMPTY_RANGE_STRATEGY,
	resolveFallbackStrategy,
} from "./bucketing"
import { Option } from "effect"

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
			...Option.match(Option.fromUndefinedOr(strategy?.enableEmptyRangeFallback), {
				onNone: () => undefined,
				onSome: (enableEmptyRangeFallback) => ({ enabled: enableEmptyRangeFallback }),
			}),
			...Option.match(Option.fromUndefinedOr(strategy?.fallbackWindowSeconds), {
				onNone: () => undefined,
				onSome: (fallbackWindowSeconds) => ({ windowSeconds: fallbackWindowSeconds }),
			}),
			...Option.match(Option.fromUndefinedOr(strategy?.maxFallbackRangeSeconds), {
				onNone: () => undefined,
				onSome: (maxFallbackRangeSeconds) => ({ maxRangeSeconds: maxFallbackRangeSeconds }),
			}),
		},
		base,
	)
}
