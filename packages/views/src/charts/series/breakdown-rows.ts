import { Number as Num, Array as Arr, Record as Rec, String as Str } from "effect"
// Shared normalization for the row-per-category charts (funnel, horizontal bar).
//
// They read `{name, value}` rows from the breakdown endpoint, but a mis-wired
// widget can hand them timeseries rows instead, and a group value can be empty.
// Both cases used to be handled inside the funnel only; the horizontal bar chart
// needs exactly the same treatment, so it lives here rather than being copied.

export type BreakdownRowKind = "timeseries" | "breakdown"

export interface BreakdownRow {
	name: string
	/** True when the source row had no usable label. */
	unnamed: boolean
	value: number
}

export function asFiniteNumber(value: unknown): number {
	const parsed = typeof value === "number" ? value : Number(value)
	return Number.isFinite(parsed) ? parsed : 0
}

/** A row cell as text; a missing or non-scalar cell reads as `fallback`. */
export function cellText(value: unknown, fallback = ""): string {
	if (typeof value === "string") return value
	if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint")
		return `${value}`
	return fallback
}

/** Raw SQL may include a bucket alongside the explicit category and measure. */
const isBucketedCategory = (row: Record<string, unknown>) =>
	"bucket" in row && "name" in row && "value" in row

/** Prefer the explicit measure on bucketed categories, otherwise the first numeric column. */
export function pickValueField(rows: ReadonlyArray<Record<string, unknown>>): string {
	const first = rows[0]
	if (first === undefined) return "value"
	if (isBucketedCategory(first)) return "value"
	for (const key of Rec.keys(first)) {
		if (key === "name") continue
		if (typeof first[key] === "number") return key
	}
	return "value"
}

/**
 * Normalize source rows into named categories. Guards the mis-wired case where a
 * categorical chart receives timeseries rows (`{bucket, seriesA, seriesB}`)
 * instead of a breakdown (`{name, value}`): rendering one "—" row per time
 * bucket is meaningless, so aggregate each numeric series across buckets into a
 * single row instead (MAP-49).
 */
export function toBreakdownRows(
	source: ReadonlyArray<Record<string, unknown>>,
	valueField: string,
	rowKind?: BreakdownRowKind,
): BreakdownRow[] {
	const first = source[0]
	// A typed query may produce two series literally called name and value.
	// Use row shape only for callers without a result contract, including SQL.
	const isTimeseriesData =
		rowKind === "timeseries" ||
		(rowKind === undefined &&
			first != null &&
			"bucket" in first &&
			!isBucketedCategory(first) &&
			(!("name" in first) || typeof first.name === "number"))
	if (isTimeseriesData) {
		const totals = new Map<string, number>()
		for (const row of source) {
			for (const [key, value] of Rec.toEntries(row)) {
				if (key === "bucket" || typeof value !== "number") continue
				totals.set(key, Num.sum(totals.get(key) ?? 0, asFiniteNumber(value)))
			}
		}
		return Array.from(totals, ([name, value]) => ({ name, unnamed: false, value })).sort((a, b) =>
			Num.subtract(b.value, a.value),
		)
	}
	return Arr.map(source, (row) => {
		const raw = Str.trim(cellText(row.name))
		return {
			name: raw === "" ? "(no value)" : raw,
			unnamed: raw === "",
			value: asFiniteNumber(row[valueField]),
		}
	})
}
