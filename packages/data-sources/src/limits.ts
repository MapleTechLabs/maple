import { Number as Num, Array as Arr } from "effect"
import { MAX_RAW_SQL_RESULT_BYTES, MAX_RAW_SQL_RESULT_ROWS } from "@maple/domain/raw-sql"
import type { QueryLimits, QueryWorkload } from "./port"

/** Same row and byte caps as raw SQL on Maple's warehouse; time and call budgets per workload. */
export const DEFAULT_LIMITS = {
	interactive: {
		maxRows: MAX_RAW_SQL_RESULT_ROWS,
		maxBytes: MAX_RAW_SQL_RESULT_BYTES,
		timeoutMs: 30_000,
		maxCalls: 50,
		maxScanRows: 10_000,
	},
	dashboard: {
		maxRows: MAX_RAW_SQL_RESULT_ROWS,
		maxBytes: MAX_RAW_SQL_RESULT_BYTES,
		timeoutMs: 15_000,
		maxCalls: 40,
		maxScanRows: 10_000,
	},
	alert: {
		maxRows: MAX_RAW_SQL_RESULT_ROWS,
		maxBytes: MAX_RAW_SQL_RESULT_BYTES,
		timeoutMs: 30_000,
		maxCalls: 20,
		maxScanRows: 5_000,
	},
} as const satisfies Record<QueryWorkload, QueryLimits>

/**
 * About how many queries Maple sends one SQL source per period (seconds), across every caller.
 * The counter is per Cloudflare location, so the figure is approximate, not a global ceiling.
 */
export const SQL_QUERY_SHARE = { limit: 30, period: 60 } as const

/** Most time buckets one query may ask for; a finer grid is refused before anything is built. */
export const MAX_TIME_BUCKETS = 10_000

const NICE_BUCKETS_SECONDS = [
	60,
	300,
	900,
	1800,
	3600,
	Num.multiply(3, 3600),
	Num.multiply(6, 3600),
	Num.multiply(12, 3600),
	86_400,
	Num.multiply(7, 86_400),
] as const
const TARGET_BUCKETS = 100

/** A bucket width giving at most ~100 points over the window, snapped to a readable size. */
export const defaultGranularitySeconds = (startMs: number, endMs: number): number => {
	const spanSeconds = Num.ReducerMax.combine(1, Num.divideUnsafe(Num.subtract(endMs, startMs), 1000))
	const wanted = Num.divideUnsafe(spanSeconds, TARGET_BUCKETS)
	return Arr.findFirst(NICE_BUCKETS_SECONDS, (bucket) => bucket >= wanted).pipe((found) =>
		found._tag === "Some" ? found.value : Num.multiply(30, 86_400),
	)
}
