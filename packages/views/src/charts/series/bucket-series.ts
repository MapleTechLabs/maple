import { Number as Num, Array as Arr } from "effect"
import { OTHER_COLOR } from "@maple/ui/lib/colors"
/**
 * Helpers for keeping high-cardinality charts readable by collapsing the
 * long tail of small series/categories into a single "Other" bucket.
 *
 * Categorical charts (pie) collapse rows; series-based charts (bar) collapse
 * the per-bucket series keys. Line/area intentionally do NOT use these — a
 * timeseries with many lines is often legitimate, and those legends scroll.
 */

/** Label used for the aggregated long-tail bucket. */
export const OTHER_LABEL = "Other"

export { OTHER_COLOR }

/** Default cap on distinct categories/series before the rest roll into "Other". */
export const MAX_CATEGORICAL = 12
export const MAX_BAR_SERIES = 12

export interface CategoricalRow {
	name: string
	value: number
	/**
	 * How many source categories this row stands for. Only set on the aggregated
	 * `"Other"` row, so a legend can say *how much* it is hiding ("Other · 39
	 * groups") instead of leaving the reader to assume the chart is everything.
	 */
	collapsedCount?: number
}

/** Real categories may already use the default or a numbered variant. */
function aggregateLabel(used: ReadonlySet<string>): string {
	let label = OTHER_LABEL
	let suffix = 2
	while (used.has(label)) {
		label = `${OTHER_LABEL} (${suffix})`
		suffix = Num.increment(suffix)
	}
	return label
}

/**
 * Keep the top `max - 1` rows by value (descending) and sum the remaining rows
 * into a single `{ name: "Other", value }` row appended at the end. When the
 * input already fits within `max`, it is returned sorted-but-unbucketed. Rows
 * are always sorted by value descending so the largest categories lead.
 */
export function bucketCategorical(
	rows: ReadonlyArray<CategoricalRow>,
	max: number = MAX_CATEGORICAL,
): CategoricalRow[] {
	const sorted = [...rows].sort((a, b) => Num.subtract(b.value, a.value))
	if (max <= 1) return sorted
	if (sorted.length <= max) return sorted

	const head = sorted.slice(0, Num.decrement(max))
	const tail = sorted.slice(Num.decrement(max))
	const otherValue = Arr.reduce(tail, 0, (sum, r) => Num.sum(sum, r.value))
	const name = aggregateLabel(new Set(Arr.map(head, (row) => row.name)))
	return [...head, { name, value: otherValue, collapsedCount: tail.length }]
}

export interface BucketedTimeseries<Row> {
	rows: Row[]
	/** Series keys to render, in display order (top series first, "Other" last). */
	keys: string[]
}

/**
 * Collapse a timeseries with many series keys down to the top `max - 1` keys
 * (ranked by total magnitude across all rows) plus an `"Other"` key that sums
 * the remaining keys within each row. Non-series fields (e.g. `bucket`) are
 * preserved. When `seriesKeys` already fits within `max`, the rows pass through
 * unchanged and `keys` is returned in its original order.
 *
 * `bucketField` names the per-row x-axis field to carry over verbatim
 * (defaults to `"bucket"`).
 */
export function bucketTimeseries<Row extends Record<string, unknown>>(
	rows: ReadonlyArray<Row>,
	seriesKeys: ReadonlyArray<string>,
	max: number = MAX_BAR_SERIES,
	bucketField: string = "bucket",
): BucketedTimeseries<Row> {
	if (max <= 1 || seriesKeys.length <= max) {
		return { rows: [...rows], keys: [...seriesKeys] }
	}

	// Rank keys by total magnitude across all rows.
	const totals = new Map<string, number>()
	for (const key of seriesKeys) totals.set(key, 0)
	for (const row of rows) {
		for (const key of seriesKeys) {
			const v = row[key]
			if (typeof v === "number" && Number.isFinite(v)) {
				totals.set(key, Num.sum(totals.get(key) ?? 0, Math.abs(v)))
			}
		}
	}

	const ranked = [...seriesKeys].sort((a, b) => Num.subtract(totals.get(b) ?? 0, totals.get(a) ?? 0))
	const topKeys = ranked.slice(0, Num.decrement(max))
	const tailKeys = new Set(ranked.slice(Num.decrement(max)))

	const topSet = new Set(topKeys)
	// A real group named "Other" can be among the leaders. Keep its label
	// and give the aggregate its own column in every bucket.
	const otherKey = aggregateLabel(new Set([...topKeys, bucketField]))
	const newRows = Arr.map(rows, (row) => {
		const next: Record<string, unknown> = {}
		next[bucketField] = row[bucketField]
		let other: number | undefined
		for (const key of seriesKeys) {
			const v = row[key]
			if (typeof v !== "number" || !Number.isFinite(v)) continue
			if (topSet.has(key)) {
				next[key] = v
			} else if (tailKeys.has(key)) {
				other = Num.sum(other ?? 0, v)
			}
		}
		if (other !== undefined) next[otherKey] = other
		return next as Row
	})

	return { rows: newRows, keys: [...topKeys, otherKey] }
}
