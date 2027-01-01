/** The middle half of a side's runs, which one slow or fast run cannot stretch. */
export type Half = readonly [number, number] | undefined

export const middleHalf = (values: ReadonlyArray<number>): Half => {
	const sorted = values.toSorted((a, b) => a - b)
	const cut = Math.floor(sorted.length / 4)
	const low = sorted[cut]
	const high = sorted[sorted.length - 1 - cut]
	return low === undefined || high === undefined ? undefined : [low, high]
}

export const fmtHalf = (half: Half, suffix: string, precision: number): string =>
	half === undefined ? "n/a" : `${half[0].toFixed(precision)} to ${half[1].toFixed(precision)}${suffix}`

/** Whether two halves share a value, so a delta between their medians is within noise. */
const overlap = (a: Half, b: Half): boolean =>
	a !== undefined && b !== undefined && a[0] <= b[1] && b[0] <= a[1]

/** A delta that is within noise says so instead of "better" or "worse". */
export const judge = (delta: string, base: Half, head: Half): string =>
	overlap(base, head) && delta !== "same"
		? `${delta.replace(/ (better|worse)$/, "")} (within noise)`
		: delta
