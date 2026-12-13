import { log2 } from "@maple/math"
import { formatValue, type RangeUnit } from "./range-format"
import { Number as Num, Array as Arr, Option } from "effect"

/** A preset range a range filter offers. */
export type RangePreset = Readonly<{ key: string; label: string; value?: string; min?: number; max?: number }>

/** One bar of a range filter's distribution. */
export type RangeBucket = Readonly<{ from: number; to: number; count: number; unbounded?: boolean }>

// A range filter's histogram buckets and its p50/p95 presets, from the warehouse's counts.

/** One non-empty log bucket as the warehouse counts it: its floor, in the control's unit. */
export interface LogBucketCount {
	readonly floor: number
	readonly count: number
}

/** Share of sessions the axis must cover before the rest folds into one overflow bar. */
const AXIS_COVERAGE = 0.99

/** The full log-spaced run (empty buckets included) from the warehouse's non-empty ones. */
export const toLogBuckets = (
	raw: ReadonlyArray<LogBucketCount>,
	stepsPerOctave: number,
): ReadonlyArray<RangeBucket> => {
	const counts = new Map(
		Arr.map(
			Arr.filter(raw, (item) => Number.isFinite(item.floor) && item.floor > 0),
			(item) => [Num.round(Num.multiply(log2(item.floor), stepsPerOctave), 0), item.count] as const,
		),
	)
	if (counts.size === 0) return []
	const steps = [...counts.keys()]
	const low = Num.ReducerMin.combineAll(steps)
	const buckets: ReadonlyArray<RangeBucket> = Array.from(
		{ length: Num.increment(Num.subtract(Num.ReducerMax.combineAll(steps), low)) },
		(_, offset) => ({
			from: 2 ** Num.divideUnsafe(Num.sum(low, offset), stepsPerOctave),
			to: 2 ** Num.divideUnsafe(Num.increment(Num.sum(low, offset)), stepsPerOctave),
			count: counts.get(Num.sum(low, offset)) ?? 0,
		}),
	)
	const total = Arr.reduce(buckets, 0, (sum, bucket) => Num.sum(sum, bucket.count))
	if (total === 0) return buckets
	const found = Arr.findFirstIndex(
		buckets,
		(_, index) =>
			Arr.reduce(buckets.slice(0, Num.increment(index)), 0, (sum, bucket) =>
				Num.sum(sum, bucket.count),
			) >= Num.multiply(total, AXIS_COVERAGE),
	)
	if (Option.isNone(found)) return buckets
	const covering = found.value
	const tail = buckets.slice(Num.increment(covering))
	const tailCount = Arr.reduce(tail, 0, (sum, bucket) => Num.sum(sum, bucket.count))
	const head = buckets.slice(0, Num.increment(covering))
	const firstTail = tail[0]
	return tailCount === 0 || firstTail === undefined
		? head
		: [...head, { from: firstTail.from, to: Number.POSITIVE_INFINITY, count: tailCount, unbounded: true }]
}

const MIN_THRESHOLD = { ms: 1, s: 1, count: 2, usd: 0.0001 } satisfies Record<RangeUnit, number>

const roundThreshold = (value: number, unit: RangeUnit): number => {
	if (unit === "s")
		return value < 60 ? Num.round(value, 0) : Num.multiply(Num.round(Num.divideUnsafe(value, 60), 0), 60)
	const rounded = Number(value.toPrecision(2))
	return unit === "count" ? Num.round(rounded, 0) : rounded
}

/** "> p50" and "> p95" shortcuts, each carrying the threshold it resolves to. */
export const percentilePresets = (p50: number, p95: number, unit: RangeUnit): ReadonlyArray<RangePreset> =>
	Arr.reduce(
		[
			["p50", p50],
			["p95", p95],
		] as const,
		[],
		(presets: ReadonlyArray<RangePreset>, [key, value]) => {
			const threshold = roundThreshold(value, unit)
			return threshold < MIN_THRESHOLD[unit] || Arr.some(presets, (preset) => preset.min === threshold)
				? presets
				: [
						...presets,
						{ key, label: `> ${key}`, value: formatValue(threshold, unit), min: threshold },
					]
		},
	)
