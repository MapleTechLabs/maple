import { BigInt as Big, Number as Num } from "effect"
import { millisToNanos, nowNanos } from "../shared/time.js"

/** Anchor the navigation to Effect's wall clock, which can re-align after a sleeping tab resumes. */
export const documentStartNanos = (): bigint => Big.subtract(nowNanos(), millisToNanos(performance.now()))

// Not `instanceof`: test DOMs and older engines have no `PerformanceNavigationTiming` global.
const isNavigationTiming = (entry: PerformanceEntry | undefined): entry is PerformanceNavigationTiming =>
	entry?.entryType === "navigation"

/**
 * Where the page load's time went before `init`, in ms since navigation start: the document's
 * first and last byte, then `init` itself (the app's scripts downloaded and evaluated).
 */
export const bootTiming = (): Record<string, number> => {
	if (typeof performance === "undefined" || typeof performance.getEntriesByType !== "function") return {}
	const entry = performance.getEntriesByType("navigation")[0]
	const document =
		isNavigationTiming(entry) && entry.responseEnd > 0
			? {
					"maple.pageload.response_start_ms": Num.round(entry.responseStart, 0),
					"maple.pageload.response_end_ms": Num.round(entry.responseEnd, 0),
				}
			: undefined
	return { ...document, "maple.pageload.init_ms": Num.round(performance.now(), 0) }
}
