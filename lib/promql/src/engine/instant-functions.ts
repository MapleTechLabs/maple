import {
	PI,
	abs as mathAbs,
	acos as mathAcos,
	acosh as mathAcosh,
	asin as mathAsin,
	asinh as mathAsinh,
	atan as mathAtan,
	atanh as mathAtanh,
	ceil as mathCeil,
	cos as mathCos,
	cosh as mathCosh,
	exp as mathExp,
	floatingDivide,
	floor as mathFloor,
	log,
	log10 as mathLog10,
	log2 as mathLog2,
	sin as mathSin,
	sinh as mathSinh,
	sqrt as mathSqrt,
	tan as mathTan,
	tanh as mathTanh,
	trunc,
} from "@maple/math"
import { Number as Num, BigInt as Big, Option, Result } from "effect"
import {
	compareLabels,
	dropMetricName,
	ensureUniqueLabelsets,
	type EvalError,
	evalError,
	isValidLabelName,
	makeLabels,
} from "./labels"
import type { InstantVector, Labels, Sample } from "./types"
import { lookup } from "../lookup"
import { anchoredRegex, type RegexMatch } from "../regex"

type R = Result.Result<InstantVector, EvalError>

const SIMPLE = {
	abs: mathAbs,
	ceil: mathCeil,
	floor: mathFloor,
	exp: mathExp,
	ln: log,
	log2: mathLog2,
	log10: mathLog10,
	sqrt: mathSqrt,
	sgn: (v) => (v < 0 ? -1 : v > 0 ? 1 : v),
	sin: mathSin,
	cos: mathCos,
	tan: mathTan,
	asin: mathAsin,
	acos: mathAcos,
	atan: mathAtan,
	sinh: mathSinh,
	cosh: mathCosh,
	tanh: mathTanh,
	asinh: mathAsinh,
	acosh: mathAcosh,
	atanh: mathAtanh,
	deg: (v) => Num.divideUnsafe(Num.multiply(v, 180), PI),
	rad: (v: number) => Num.divideUnsafe(Num.multiply(v, PI), 180),
} satisfies Record<string, (v: number) => number>

/** Go's time functions on `time.Unix(floor(v), 0).UTC()`. */
interface CivilTime {
	readonly year: number
	readonly month: number
	readonly day: number
	readonly dayOfYear: number
	readonly weekday: number
	readonly hour: number
	readonly minute: number
}

const INT64_MAX = Big.decrement(2n ** 63n)
const INT64_MIN = -(2n ** 63n)

/** Go's int64(f): truncates toward zero, saturating (NaN is 0) as on the arm64 reference build. */
const goInt64 = (value: number): bigint => {
	if (Number.isNaN(value)) return 0n
	if (value >= 2 ** 63) return INT64_MAX
	if (value < -(2 ** 63)) return INT64_MIN
	return BigInt(trunc(value))
}

const isLeap = (year: number): boolean =>
	(Num.remainder(year, 4) === 0 && Num.remainder(year, 100) !== 0) || Num.remainder(year, 400) === 0

/** Proleptic Gregorian UTC fields of whole unix seconds (Hinnant's civil_from_days), past JS Date's range. */
const civilTime = (unixSeconds: bigint): CivilTime => {
	const floorDays = Big.subtract(
		Big.divideUnsafe(unixSeconds, 86_400n),
		Big.remainder(unixSeconds, 86_400n) < 0n ? 1n : 0n,
	)
	const secondOfDay = Number(Big.subtract(unixSeconds, Big.multiply(floorDays, 86_400n)))
	const days = Number(floorDays)
	const z = Num.sum(days, 719_468)
	const era = mathFloor(Num.divideUnsafe(z, 146_097))
	const dayOfEra = Num.subtract(z, Num.multiply(era, 146_097))
	const yearOfEra = mathFloor(
		Num.divideUnsafe(
			Num.subtract(
				Num.sum(
					Num.subtract(dayOfEra, mathFloor(Num.divideUnsafe(dayOfEra, 1460))),
					mathFloor(Num.divideUnsafe(dayOfEra, 36_524)),
				),
				mathFloor(Num.divideUnsafe(dayOfEra, 146_096)),
			),
			365,
		),
	)
	const dayOfMarchYear = Num.subtract(
		dayOfEra,
		Num.subtract(
			Num.sum(Num.multiply(365, yearOfEra), mathFloor(Num.divideUnsafe(yearOfEra, 4))),
			mathFloor(Num.divideUnsafe(yearOfEra, 100)),
		),
	)
	const monthFromMarch = mathFloor(Num.divideUnsafe(Num.sum(Num.multiply(5, dayOfMarchYear), 2), 153))
	const day = Num.increment(
		Num.subtract(
			dayOfMarchYear,
			mathFloor(Num.divideUnsafe(Num.sum(Num.multiply(153, monthFromMarch), 2), 5)),
		),
	)
	const month = monthFromMarch < 10 ? Num.sum(monthFromMarch, 3) : Num.subtract(monthFromMarch, 9)
	const year = Num.sum(Num.sum(yearOfEra, Num.multiply(era, 400)), month <= 2 ? 1 : 0)
	// Days from 1 Jan to 1 Mar, then the March-based day count.
	const marchFirst = Num.sum(59, isLeap(year) ? 1 : 0)
	const dayOfYear =
		month <= 2 ? Num.subtract(dayOfMarchYear, 305) : Num.increment(Num.sum(marchFirst, dayOfMarchYear))
	return {
		year,
		month,
		day,
		dayOfYear,
		weekday: Num.remainder(Num.sum(Num.remainder(Num.sum(days, 4), 7), 7), 7),
		hour: mathFloor(Num.divideUnsafe(secondOfDay, 3600)),
		minute: mathFloor(Num.divideUnsafe(Num.remainder(secondOfDay, 3600), 60)),
	}
}

const DAYS_IN_MONTH = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]

const DATE = {
	day_of_month: (d) => d.day,
	day_of_week: (d) => d.weekday,
	day_of_year: (d) => d.dayOfYear,
	days_in_month: (d) =>
		d.month === 2 && isLeap(d.year) ? 29 : (DAYS_IN_MONTH[Num.decrement(d.month)] ?? 31),
	hour: (d) => d.hour,
	minute: (d) => d.minute,
	month: (d) => d.month,
	year: (d: CivilTime) => d.year,
} satisfies Record<string, (d: CivilTime) => number>

/** Applies `f` to every value and drops __name__, like Prometheus' simpleFloatFunc. */
const mapValues = (vector: InstantVector, evalTimeMs: number, f: (v: number) => number): R =>
	ensureUniqueLabelsets(
		vector.map((s) => ({ labels: dropMetricName(s.labels), value: f(s.value), t: evalTimeMs })),
	)

const numberParam = (
	params: ReadonlyArray<number | string>,
	index: number,
	func: string,
): Result.Result<number, EvalError> => {
	const value = params[index]
	return typeof value === "number"
		? Result.succeed(value)
		: Result.fail(evalError(`${func}: expected a number argument`))
}

const stringParam = (
	params: ReadonlyArray<number | string>,
	index: number,
	func: string,
): Result.Result<string, EvalError> => {
	const value = params[index]
	return typeof value === "string"
		? Result.succeed(value)
		: Result.fail(evalError(`${func}: expected a string argument`))
}

const MAX_INT64 = 9_223_372_036_854_775_807n

/** strconv.Atoi on a digit chunk: undefined when it is not digits or overflows int64. */
const atoi = (chunk: string): bigint | undefined => {
	if (!/^\d+$/.test(chunk)) return undefined
	const n = BigInt(chunk)
	return n > MAX_INT64 ? undefined : n
}

/** A port of github.com/facette/natsort Compare, which Prometheus' sort_by_label uses. */
export const natsortLess = (a: string, b: string): boolean => {
	const chunksA = a.match(/\d+|\D+/g) ?? []
	const chunksB = b.match(/\d+|\D+/g) ?? []
	for (let i = 0; i < chunksA.length; i = Num.increment(i)) {
		if (i >= chunksB.length) return false
		const ca = chunksA[i] ?? ""
		const cb = chunksB[i] ?? ""
		const ia = atoi(ca)
		const ib = atoi(cb)
		const both = ia !== undefined && ib !== undefined
		if (both ? ia === ib : ca === cb) {
			if (i === Num.decrement(chunksA.length)) return true
			if (i === Num.decrement(chunksB.length)) return false
			continue
		}
		return both ? ia < ib : ca < cb
	}
	return false
}

const sortByLabel = (vector: InstantVector, names: ReadonlyArray<string>, desc: boolean): InstantVector =>
	[...vector].sort((a, b) => {
		for (const name of names) {
			const va = lookup(a.labels, name) ?? ""
			const vb = lookup(b.labels, name) ?? ""
			if (va === vb) continue
			return natsortLess(va, vb) === desc ? 1 : -1
		}
		return desc ? -compareLabels(a.labels, b.labels) : compareLabels(a.labels, b.labels)
	})

/** sort and sort_desc: NaN sorts last either way, like Prometheus' value heaps. */
const sortByValue = (vector: InstantVector, desc: boolean): InstantVector =>
	[...vector].sort((a, b) => {
		const an = Number.isNaN(a.value)
		const bn = Number.isNaN(b.value)
		if (an || bn) return an === bn ? 0 : an ? 1 : -1
		if (a.value === b.value) return 0
		return a.value < b.value === desc ? 1 : -1
	})

/** Go's regexp.Expand: `$1`, `${1}`, `$name`, `${name}`, `$$`; a malformed `$` is copied as is. */
export const expandTemplate = (template: string, match: RegexMatch): string => {
	let out = ""
	let rest = template
	while (rest.length > 0) {
		const dollar = rest.indexOf("$")
		if (dollar < 0) return `${out}${rest}`
		out = `${out}${rest.slice(0, dollar)}`
		rest = rest.slice(dollar)
		if (rest.startsWith("$$")) {
			out += "$"
			rest = rest.slice(2)
			continue
		}
		const ref = /^\$(?:\{(\w+)\}|(\w+))/.exec(rest)
		const name = ref?.[1] ?? ref?.[2]
		if (ref === null || name === undefined) {
			out += "$"
			rest = rest.slice(1)
			continue
		}
		rest = rest.slice(ref[0].length)
		out = `${out}${(/^\d+$/.test(name) ? match.group(Number(name)) : match.group(name)) ?? ""}`
	}
	return out
}

const setLabel = (labels: Labels, name: string, value: string): Labels =>
	makeLabels([...Object.entries(labels).filter(([n]) => n !== name), [name, value]])

const labelReplace = (vector: InstantVector, params: ReadonlyArray<number | string>, evalTimeMs: number): R =>
	Result.gen(function* () {
		const dst = yield* stringParam(params, 0, "label_replace")
		const repl = yield* stringParam(params, 1, "label_replace")
		const src = yield* stringParam(params, 2, "label_replace")
		const regexStr = yield* stringParam(params, 3, "label_replace")
		const regex = anchoredRegex(regexStr)
		if (Option.isNone(regex)) {
			return yield* Result.fail(evalError(`invalid regular expression in label_replace(): ${regexStr}`))
		}
		if (!isValidLabelName(dst)) {
			return yield* Result.fail(evalError(`invalid destination label name in label_replace(): ${dst}`))
		}
		const out = vector.map((s): Sample => {
			const match = regex.value.exec(lookup(s.labels, src) ?? "")
			const labels =
				match === undefined ? s.labels : setLabel(s.labels, dst, expandTemplate(repl, match))
			return { labels, value: s.value, t: evalTimeMs }
		})
		return yield* ensureUniqueLabelsets(out)
	})

const labelJoin = (vector: InstantVector, params: ReadonlyArray<number | string>, evalTimeMs: number): R =>
	Result.gen(function* () {
		const dst = yield* stringParam(params, 0, "label_join")
		const sep = yield* stringParam(params, 1, "label_join")
		const srcs: string[] = []
		for (let i = 2; i < params.length; i = Num.increment(i)) {
			const src = yield* stringParam(params, i, "label_join")
			if (!isValidLabelName(src)) {
				return yield* Result.fail(evalError(`invalid source label name in label_join(): ${src}`))
			}
			srcs.push(src)
		}
		if (!isValidLabelName(dst)) {
			return yield* Result.fail(evalError(`invalid destination label name in label_join(): ${dst}`))
		}
		const out = vector.map((s): Sample => {
			const joined = srcs.map((src) => lookup(s.labels, src) ?? "").join(sep)
			return { labels: setLabel(s.labels, dst, joined), value: s.value, t: evalTimeMs }
		})
		return yield* ensureUniqueLabelsets(out)
	})

const clamp = (vector: InstantVector, min: number, max: number, evalTimeMs: number): R =>
	max < min
		? Result.succeed([])
		: mapValues(vector, evalTimeMs, (v) => Num.ReducerMax.combine(min, Num.ReducerMin.combine(max, v)))

export const instantFunction = (
	func: string,
	vector: InstantVector,
	params: ReadonlyArray<number | string>,
	evalTimeMs: number,
): R => {
	const simple = lookup(SIMPLE, func)
	if (simple !== undefined) return mapValues(vector, evalTimeMs, simple)
	const date = lookup(DATE, func)
	if (date !== undefined) return mapValues(vector, evalTimeMs, (v) => date(civilTime(goInt64(v))))
	switch (func) {
		case "clamp":
			return Result.flatMap(
				Result.all([numberParam(params, 0, func), numberParam(params, 1, func)]),
				([min, max]) => clamp(vector, min, max, evalTimeMs),
			)
		case "clamp_min":
			return Result.flatMap(numberParam(params, 0, func), (min) =>
				clamp(vector, min, Infinity, evalTimeMs),
			)
		case "clamp_max":
			return Result.flatMap(numberParam(params, 0, func), (max) =>
				clamp(vector, -Infinity, max, evalTimeMs),
			)
		case "round": {
			const toNearest = params.length === 0 ? Result.succeed(1) : numberParam(params, 0, func)
			return Result.flatMap(toNearest, (n) => {
				const inverse = floatingDivide(1, n)
				return mapValues(vector, evalTimeMs, (v) =>
					floatingDivide(mathFloor(Num.sum(Num.multiply(v, inverse), 0.5)), inverse),
				)
			})
		}
		case "timestamp":
			return ensureUniqueLabelsets(
				vector.map((s) => ({
					labels: dropMetricName(s.labels),
					value: Num.divideUnsafe(s.t, 1000),
					t: evalTimeMs,
				})),
			)
		case "label_replace":
			return labelReplace(vector, params, evalTimeMs)
		case "label_join":
			return labelJoin(vector, params, evalTimeMs)
		case "sort":
		case "sort_desc":
			return Result.succeed(
				sortByValue(vector, func === "sort_desc").map((s) => ({ ...s, t: evalTimeMs })),
			)
		case "sort_by_label":
		case "sort_by_label_desc":
			return Result.flatMap(Result.all(params.map((_, i) => stringParam(params, i, func))), (names) =>
				Result.succeed(
					sortByLabel(vector, names, func === "sort_by_label_desc").map((s) => ({
						...s,
						t: evalTimeMs,
					})),
				),
			)
		default:
			return Result.fail(evalError(`function ${func} is not supported on instant vectors`))
	}
}
