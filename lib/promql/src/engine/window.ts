import * as Num from "effect/Number"
import { floatingDivide, sqrt } from "@maple/math"
import { kahanInc, quantile } from "./aggregate"
import type { SampleBucket } from "./types"

// quantile_over_time shares the aggregation's quantile, so both read infinities the same way.
export { quantile }

/** Index of the first bucket whose `end` is greater than `t` (buckets sorted by `end`). */
const upperBound = (buckets: ReadonlyArray<SampleBucket>, t: number): number => {
	let lo = 0
	let hi = buckets.length
	while (lo < hi) {
		const mid = Num.sum(lo, hi) >>> 1
		if ((buckets[mid]?.end ?? Number.POSITIVE_INFINITY) <= t) lo = Num.increment(mid)
		else hi = mid
	}
	return lo
}

/**
 * The buckets of one window `(fromMs, toMs]`. Buckets are aligned with window
 * edges, so a bucket belongs to the window when its `end` does.
 */
export interface Window {
	readonly buckets: ReadonlyArray<SampleBucket>
	readonly from: number
	readonly to: number
	readonly fromMs: number
	readonly toMs: number
}

export const windowOf = (buckets: ReadonlyArray<SampleBucket>, fromMs: number, toMs: number): Window => ({
	buckets,
	from: upperBound(buckets, fromMs),
	to: upperBound(buckets, toMs),
	fromMs,
	toMs,
})

const isEmpty = (w: Window): boolean => w.to <= w.from

const at = (w: Window, index: number): SampleBucket | undefined => w.buckets[index]

export const sampleCount = (w: Window): number => {
	let n = 0
	for (let i = w.from; i < w.to; i = Num.increment(i)) n = Num.sum(n, at(w, i)?.count ?? 0)
	return n
}

interface PairTotals {
	readonly increase: number
	readonly resets: number
	readonly changes: number
}

/**
 * Pair statistics inside the window: each bucket's own pairs plus the pairs between neighbours.
 * `increase` starts at `start` and adds the value before every counter reset, as Prometheus does.
 */
const pairTotals = (w: Window, start: number): PairTotals => {
	let increase = start
	let resets = 0
	let changes = 0
	let previous: SampleBucket | undefined
	for (let i = w.from; i < w.to; i = Num.increment(i)) {
		const b = at(w, i)
		if (b === undefined) continue
		if (previous !== undefined && b.firstV < previous.lastV) {
			increase = Num.sum(increase, previous.lastV)
			resets = Num.increment(resets)
		}
		increase = Num.sum(increase, b.resetSum)
		resets = Num.sum(resets, b.resets)
		changes = Num.sum(changes, b.changes)
		if (previous !== undefined) {
			if (b.firstV !== previous.lastV && !(Number.isNaN(b.firstV) && Number.isNaN(previous.lastV)))
				changes = Num.increment(changes)
		}
		previous = b
	}
	return { increase, resets, changes }
}

/**
 * rate, increase and delta: Prometheus' `extrapolatedRate`. The window is
 * `(fromMs, toMs]`; at least two samples are needed.
 */
export const extrapolatedRate = (
	w: Window,
	rangeMs: number,
	isCounter: boolean,
	isRate: boolean,
): number | undefined => {
	if (isEmpty(w)) return undefined
	const first = at(w, w.from)
	const last = at(w, Num.decrement(w.to))
	if (first === undefined || last === undefined) return undefined
	const count = sampleCount(w)
	if (count < 2) return undefined
	const difference = Num.subtract(last.lastV, first.firstV)
	let result = isCounter ? pairTotals(w, difference).increase : difference
	const sampledInterval = Num.divideUnsafe(Num.subtract(last.lastT, first.firstT), 1000)
	// Prometheus' storage never holds two samples at one timestamp; ours can, so no result.
	if (sampledInterval <= 0) return undefined
	const averageBetween = Num.divideUnsafe(sampledInterval, Num.decrement(count))
	const threshold = Num.multiply(averageBetween, 1.1)
	let toStart = Num.divideUnsafe(Num.subtract(first.firstT, w.fromMs), 1000)
	let toEnd = Num.divideUnsafe(Num.subtract(w.toMs, last.lastT), 1000)
	if (toStart >= threshold) toStart = Num.divideUnsafe(averageBetween, 2)
	if (isCounter && result > 0 && first.firstV >= 0) {
		// Counters cannot go below zero: never extrapolate past the zero point.
		const toZero = Num.multiply(sampledInterval, Num.divideUnsafe(first.firstV, result))
		if (toZero < toStart) toStart = toZero
	}
	if (toEnd >= threshold) toEnd = Num.divideUnsafe(averageBetween, 2)
	let factor = Num.divideUnsafe(Num.sum(Num.sum(sampledInterval, toStart), toEnd), sampledInterval)
	if (isRate) factor = Num.divideUnsafe(factor, Num.divideUnsafe(rangeMs, 1000))
	result = Num.multiply(result, factor)
	return result
}

/** The last two samples of the window, oldest first. */
const lastTwo = (w: Window): readonly [{ t: number; v: number }, { t: number; v: number }] | undefined => {
	if (isEmpty(w)) return undefined
	const last = at(w, Num.decrement(w.to))
	if (last === undefined) return undefined
	if (last.count >= 2)
		return [
			{ t: last.prevT, v: last.prevV },
			{ t: last.lastT, v: last.lastV },
		]
	const before = Num.subtract(w.to, 2) >= w.from ? at(w, Num.subtract(w.to, 2)) : undefined
	if (before === undefined) return undefined
	return [
		{ t: before.lastT, v: before.lastV },
		{ t: last.lastT, v: last.lastV },
	]
}

/** irate and idelta: Prometheus' `instantValue`. */
export const instantValue = (w: Window, isRate: boolean): number | undefined => {
	const pair = lastTwo(w)
	if (pair === undefined) return undefined
	const [previous, last] = pair
	const value = isRate && last.v < previous.v ? last.v : Num.subtract(last.v, previous.v)
	const interval = Num.subtract(last.t, previous.t)
	if (interval === 0) return undefined
	return isRate ? Num.divideUnsafe(value, Num.divideUnsafe(interval, 1000)) : value
}

export const resets = (w: Window): number | undefined => (isEmpty(w) ? undefined : pairTotals(w, 0).resets)

export const changes = (w: Window): number | undefined => (isEmpty(w) ? undefined : pairTotals(w, 0).changes)

interface Moments {
	readonly count: number
	readonly sum: number
	readonly sumSquares: number
	readonly min: number
	readonly max: number
}

const moments = (w: Window): Moments => {
	let count = 0
	let sum = 0
	let sumSquares = 0
	let min = Number.NaN
	let max = Number.NaN
	for (let i = w.from; i < w.to; i = Num.increment(i)) {
		const b = at(w, i)
		if (b === undefined) continue
		count = Num.sum(count, b.count)
		sum = Num.sum(sum, b.sum)
		sumSquares = Num.sum(sumSquares, b.sumSquares)
		// Prometheus replaces a NaN extreme with any real value it meets.
		if (b.min < min || Number.isNaN(min)) min = b.min
		if (b.max > max || Number.isNaN(max)) max = b.max
	}
	return { count, sum, sumSquares, min, max }
}

/**
 * Prometheus' stdvar_over_time: Welford with Kahan sums over the raw values. Moments
 * (sum of squares minus squared mean) cancel catastrophically on large gauges.
 */
const stdvar = (values: ReadonlyArray<number>): number => {
	let count = 0
	let mean = 0
	let cMean = 0
	let aux = 0
	let cAux = 0
	for (const v of values) {
		count = Num.increment(count)
		const delta = Num.subtract(v, Num.sum(mean, cMean))
		;[mean, cMean] = kahanInc(Num.divideUnsafe(delta, count), mean, cMean)
		;[aux, cAux] = kahanInc(Num.multiply(delta, Num.subtract(v, Num.sum(mean, cMean))), aux, cAux)
	}
	return Num.divideUnsafe(Num.sum(aux, cAux), count)
}

/**
 * Prometheus' sum_over_time and avg_over_time: Kahan sums, and for the mean an incremental
 * mean once the running sum would overflow. A bucket adds its pre-summed count at once.
 */
const kahanOverTime = (w: Window, mean: boolean): number => {
	let sum = 0
	let c = 0
	let count = 0
	let average = 0
	let incremental = false
	for (let i = w.from; i < w.to; i = Num.increment(i)) {
		const b = at(w, i)
		if (b === undefined || b.count === 0) continue
		const next = Num.sum(count, b.count)
		// The bucket's own compensation joins the running one, so no lost low bits are dropped.
		const bucketC = b.sumC ?? 0
		if (!incremental) {
			const [newSum, newC] = kahanInc(b.sum, sum, c)
			if (!mean || count === 0 || (newSum !== Infinity && newSum !== -Infinity)) {
				;[sum, c, count] = [newSum, Num.sum(newC, bucketC), next]
				continue
			}
			incremental = true
			average = Num.divideUnsafe(sum, count)
			c = Num.divideUnsafe(c, count)
		}
		const q = Num.divideUnsafe(count, next)
		;[average, c] = kahanInc(
			Num.divideUnsafe(b.sum, next),
			Num.multiply(q, average),
			Num.sum(Num.multiply(q, c), Num.divideUnsafe(bucketC, next)),
		)
		count = next
	}
	if (!mean) return sum === Infinity || sum === -Infinity ? sum : Num.sum(sum, c)
	return incremental
		? Num.sum(average, c)
		: Num.sum(Num.divideUnsafe(sum, count), Num.divideUnsafe(c, count))
}

export type OverTimeFunction =
	| "avg_over_time"
	| "sum_over_time"
	| "count_over_time"
	| "min_over_time"
	| "max_over_time"
	| "last_over_time"
	| "present_over_time"
	| "stddev_over_time"
	| "stdvar_over_time"

export const overTime = (func: OverTimeFunction, w: Window): number | undefined => {
	if (isEmpty(w)) return undefined
	if (func === "last_over_time") return at(w, Num.decrement(w.to))?.lastV
	if (func === "present_over_time") return 1
	const m = moments(w)
	if (m.count === 0) return undefined
	switch (func) {
		case "avg_over_time":
			return kahanOverTime(w, true)
		case "sum_over_time":
			return kahanOverTime(w, false)
		case "count_over_time":
			return m.count
		case "min_over_time":
			return m.min
		case "max_over_time":
			return m.max
		case "stddev_over_time":
			return sqrt(stdvar(windowValues(w)))
		case "stdvar_over_time":
			return stdvar(windowValues(w))
	}
}

/**
 * The window's last sample, which instant selectors report with its own timestamp; none when a
 * stale marker follows it inside the window, so the series ends there instead of looking back.
 */
export const lastSample = (w: Window): { readonly t: number; readonly v: number } | undefined => {
	if (isEmpty(w)) return undefined
	const last = at(w, Num.decrement(w.to))
	if (last === undefined) return undefined
	const staleT = last.staleT ?? 0
	return staleT > 0 && staleT <= w.toMs ? undefined : { t: last.lastT, v: last.lastV }
}

/**
 * Prometheus' `linearRegression` with x in seconds relative to `interceptMs`, Kahan-summed.
 * A one-sample bucket gives its x exactly; larger buckets' sums are relative to `originMs`, so they are shifted.
 */
export const linearRegression = (
	w: Window,
	originMs: number,
	interceptMs: number,
): { readonly slope: number; readonly intercept: number } | undefined => {
	const d = Num.divideUnsafe(Num.subtract(interceptMs, originMs), 1000)
	let n = 0
	let [sumX, cX, sumY, cY, sumXX, cXX, sumXY, cXY] = [0, 0, 0, 0, 0, 0, 0, 0]
	for (let i = w.from; i < w.to; i = Num.increment(i)) {
		const b = at(w, i)
		if (b === undefined) continue
		n = Num.sum(n, b.count)
		const x = Num.divideUnsafe(Num.subtract(b.firstT, interceptMs), 1000)
		const single = b.count === 1
		;[sumX, cX] = kahanInc(single ? x : Num.subtract(b.sumT, Num.multiply(b.count, d)), sumX, cX)
		;[sumY, cY] = kahanInc(b.sum, sumY, Num.sum(cY, b.sumC ?? 0))
		;[sumXX, cXX] = kahanInc(
			single
				? Num.multiply(x, x)
				: Num.sum(
						Num.subtract(b.sumTT, Num.multiply(Num.multiply(2, d), b.sumT)),
						Num.multiply(Num.multiply(b.count, d), d),
					),
			sumXX,
			cXX,
		)
		;[sumXY, cXY] = kahanInc(
			single ? Num.multiply(x, b.firstV) : Num.subtract(b.sumTV, Num.multiply(d, b.sum)),
			sumXY,
			cXY,
		)
	}
	if (n < 2) return undefined
	const m = moments(w)
	// Constant only when every value is: a NaN sample leaves min equal to max but the sums NaN.
	if (m.min === m.max && !Number.isNaN(sumY)) {
		// A constant series: slope 0, unless it is constantly infinite.
		return Number.isFinite(m.min)
			? { slope: 0, intercept: m.min }
			: { slope: Number.NaN, intercept: Number.NaN }
	}
	;[sumX, sumY, sumXX, sumXY] = [
		Num.sum(sumX, cX),
		Num.sum(sumY, cY),
		Num.sum(sumXX, cXX),
		Num.sum(sumXY, cXY),
	]
	const covXY = Num.subtract(sumXY, Num.divideUnsafe(Num.multiply(sumX, sumY), n))
	const varX = Num.subtract(sumXX, Num.divideUnsafe(Num.multiply(sumX, sumX), n))
	const slope = floatingDivide(covXY, varX)
	return {
		slope,
		intercept: Num.subtract(Num.divideUnsafe(sumY, n), Num.divideUnsafe(Num.multiply(slope, sumX), n)),
	}
}

/** Raw-mode sample values of the window, in time order. */
export const windowValues = (w: Window): number[] => {
	const out: number[] = []
	for (let i = w.from; i < w.to; i = Num.increment(i)) {
		const b = at(w, i)
		if (b === undefined) continue
		if (b.values !== undefined) out.push(...b.values)
		else out.push(b.lastV)
	}
	return out
}

/** double_exponential_smoothing, Prometheus semantics. */
export const doubleExponentialSmoothing = (
	values: ReadonlyArray<number>,
	sf: number,
	tf: number,
): number | undefined => {
	if (values.length < 2 || sf <= 0 || sf >= 1 || tf <= 0 || tf >= 1) return undefined
	const first = values[0] ?? 0
	const second = values[1] ?? 0
	let s0 = 0
	let s1 = first
	let b = Num.subtract(second, first)
	for (let i = 1; i < values.length; i = Num.increment(i)) {
		const x = Num.multiply(sf, values[i] ?? 0)
		if (i > 1) b = Num.sum(Num.multiply(tf, Num.subtract(s1, s0)), Num.multiply(Num.subtract(1, tf), b))
		s0 = s1
		s1 = Num.sum(x, Num.multiply(Num.subtract(1, sf), Num.sum(s0, b)))
	}
	return s1
}
