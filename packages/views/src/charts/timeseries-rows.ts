import { Number as Num, Array as Arr, Option } from "effect"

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

const stacksBelowZero = (value: number, key: string, negativeAtZero?: ReadonlySet<string>) =>
	value < 0 || (value === 0 && negativeAtZero?.has(key) === true)

/** Each sign stacks out from zero, so a credit never covers a charge. */
export const stackBases = (
	row: TimeseriesRow,
	series: ReadonlyArray<{ readonly key: string }>,
	negativeAtZero?: ReadonlySet<string>,
) => {
	const bases: Record<string, number> = {}
	let positive = 0
	let negative = 0
	for (const { key } of series) {
		const value = asFiniteNumber(row[key])
		if (stacksBelowZero(value, key, negativeAtZero)) {
			bases[key] = negative
			negative = Num.sum(negative, value)
		} else {
			bases[key] = positive
			positive = Num.sum(positive, value)
		}
	}
	return bases
}

/** Read a stack from top to bottom, crossing zero before the first credit. */
export const stackTooltipOrder = <A extends { readonly key: string }>(
	row: TimeseriesRow,
	series: ReadonlyArray<A>,
	negativeAtZero?: ReadonlySet<string>,
): ReadonlyArray<A> => {
	const above: Array<A> = []
	const below: Array<A> = []
	for (const entry of series) {
		const value = asFiniteNumber(row[entry.key])
		if (stacksBelowZero(value, entry.key, negativeAtZero)) below.push(entry)
		else above.push(entry)
	}
	return [...Arr.reverse(above), ...below]
}

/** Credits reduce the displayed total, but only positive contributions have a share. */
export const stackTotals = (row: TimeseriesRow, visibleKeys: ReadonlyArray<string>) => {
	let total = 0
	let positiveTotal = 0
	for (const key of visibleKeys) {
		const value = asFiniteNumber(row[key])
		total = Num.sum(total, value)
		positiveTotal = Num.sum(positiveTotal, Num.ReducerMax.combine(0, value))
	}
	return { total, positiveTotal }
}

export const formatShare = (value: number, positiveTotal: number): Option.Option<string> => {
	if (value <= 0 || positiveTotal <= 0) return Option.none()
	const pct = Num.multiply(Num.divideUnsafe(value, positiveTotal), 100)
	return Option.some(pct < 1 ? "<1%" : `${Num.round(pct, 0)}%`)
}

export const rowsDomainMs = (
	rows: ReadonlyArray<{ readonly date: Date }>,
): readonly [number, number] | undefined => {
	const first = rows[0]?.date.getTime()
	const last = rows[Num.decrement(rows.length)]?.date.getTime()
	if (first === undefined || last === undefined || !Number.isFinite(first) || !Number.isFinite(last))
		return undefined
	return [Num.ReducerMin.combine(first, last), Num.ReducerMax.combine(first, last)]
}
