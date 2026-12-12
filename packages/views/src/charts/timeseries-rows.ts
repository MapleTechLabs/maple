import { Option } from "effect"

// The timeseries row type and helpers, chart-library-free. The axis context and x axis are @maple/ui's framework-free `plot/timeseries-axis`.

export type { TimeseriesAxisContext } from "./plot/timeseries-axis"

/** One normalised row: the bucket, its parsed date, and every series value by key. */
export interface TimeseriesRow extends Record<string, unknown> {
	bucket: string
	date: Date
	partial?: boolean
}

export const asFiniteNumber = (value: unknown): number => {
	const parsed = typeof value === "number" ? value : Number(value)
	return Number.isFinite(parsed) ? parsed : 0
}

/** Credits reduce the displayed total, but only positive contributions have a share. */
export const stackTotals = (row: TimeseriesRow, visibleKeys: ReadonlyArray<string>) => {
	let total = 0
	let positiveTotal = 0
	for (const key of visibleKeys) {
		const value = asFiniteNumber(row[key])
		total += value
		positiveTotal += Math.max(0, value)
	}
	return { total, positiveTotal }
}

export const formatShare = (value: number, positiveTotal: number): Option.Option<string> => {
	if (value <= 0 || positiveTotal <= 0) return Option.none()
	const pct = (value / positiveTotal) * 100
	return Option.some(pct < 1 ? "<1%" : `${Math.round(pct)}%`)
}

export const rowsDomainMs = (
	rows: ReadonlyArray<{ readonly date: Date }>,
): readonly [number, number] | undefined => {
	const first = rows[0]?.date.getTime()
	const last = rows[rows.length - 1]?.date.getTime()
	if (first === undefined || last === undefined || !Number.isFinite(first) || !Number.isFinite(last))
		return undefined
	return [Math.min(first, last), Math.max(first, last)]
}
