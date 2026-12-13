// Platform-wide ingest volume shown in the hero. Hardcoded on purpose — bump
// these by hand when you want to refresh the figure.
import * as Num from "effect/Number"
const MANAGED_DATA_POINTS = 3_100_000_000 // managed warehouse (Tinybird)
const SELF_HOSTED_DATA_POINTS = 76_900_000_000 // self-hosted (BYO ClickHouse)

export const DATA_POINTS_INGESTED = Num.sum(MANAGED_DATA_POINTS, SELF_HOSTED_DATA_POINTS)

const compact = new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 })

/** Formats the count compactly, e.g. 80_000_000_000 → "80B". */
export function formatDataPoints(n: number): string {
	return compact.format(n)
}
