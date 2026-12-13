/**
 * Where two observations first disagree. Arrays and plain records compare member by member,
 * everything else with `Object.is`, so -0 differs from 0 and NaN equals NaN (Effect's `Equal`
 * treats -0 and 0 as one, which hides exactly the edges an oracle is for).
 */
import {
	Number as Num,
	Array as Arr,
	Formatter,
	Option,
	Predicate,
	Record as Rec,
	Result,
	String as Str,
} from "effect"

export interface Difference {
	/** Where the values part, as `.field[index]` steps from the root. Empty at the root. */
	readonly path: string
	readonly actual: unknown
	readonly expected: unknown
}

type Plain = Readonly<Record<string, unknown>>

const MISSING = "<missing>"

const isPlain = (value: unknown): value is Plain =>
	Predicate.isObject(value) && !Arr.isArray(value) && Object.getPrototypeOf(value) === Object.prototype

/** When two leaves agree. */
// BOUNDARY: leaves are any observed value; a comparator narrows them itself.
export type Same = (actual: unknown, expected: unknown) => boolean

/** Numbers within `relative` of each other (scaled by the larger, at least 1); other leaves by `Object.is`. */
export const near =
	(relative: number): Same =>
	(actual, expected) =>
		typeof actual === "number" &&
		typeof expected === "number" &&
		Number.isFinite(actual) &&
		Number.isFinite(expected)
			? Math.abs(Num.subtract(actual, expected)) <=
				Num.multiply(relative, Num.ReducerMax.combineAll([1, Math.abs(actual), Math.abs(expected)]))
			: Object.is(actual, expected)

/**
 * The first place `actual` and `expected` differ, depth first, or none when they agree everywhere.
 * Leaves agree by `same` (default `Object.is`).
 */
export const firstDifference = (
	actual: unknown,
	expected: unknown,
	same: Same = Object.is,
): Option.Option<Difference> => walk(actual, expected, "", same)

const walk = (actual: unknown, expected: unknown, path: string, same: Same): Option.Option<Difference> => {
	if (Arr.isArray(actual) && Arr.isArray(expected)) {
		const length = Num.ReducerMax.combine(actual.length, expected.length)
		if (length === 0) return Option.none()
		return Arr.findFirst(Arr.range(0, Num.decrement(length)), (index) => {
			const at = `${path}[${index}]`
			const a = Arr.get(actual, index)
			const e = Arr.get(expected, index)
			return Option.isSome(a) && Option.isSome(e)
				? walk(a.value, e.value, at, same)
				: Option.some({
						path: at,
						actual: Option.getOrElse(a, () => MISSING),
						expected: Option.getOrElse(e, () => MISSING),
					})
		})
	}
	if (isPlain(actual) && isPlain(expected)) {
		const keys = Arr.dedupe([...Rec.keys(expected), ...Rec.keys(actual)])
		return Arr.findFirst(keys, (key) => {
			const at = `${path}.${key}`
			const a = Rec.get(actual, key)
			const e = Rec.get(expected, key)
			return Option.isSome(a) && Option.isSome(e)
				? walk(a.value, e.value, at, same)
				: Option.some({
						path: at,
						actual: Option.getOrElse(a, () => MISSING),
						expected: Option.getOrElse(e, () => MISSING),
					})
		})
	}
	return same(actual, expected) ? Option.none() : Option.some({ path, actual, expected })
}

/** A value for a failure message, -0 kept, cut at 600 characters. Total: a cycle prints
 * `[Circular]` and a value that throws while read prints `<unprintable>`, so a failure stays typed. */
export const show = (value: unknown): string => {
	const text = Result.getOrElse(
		Result.try(() => render(value, new Set())),
		() => "<unprintable>",
	)
	return text.length > 600 ? `${Str.slice(text, 0, 600)}…` : text
}

// `open` holds the arrays and records on the current path, so shared non-cyclic members still print.
const render = (value: unknown, open: Set<object>): string => {
	if (typeof value === "number") return Object.is(value, -0) ? "-0" : String(value)
	if (!Arr.isArray(value) && !isPlain(value)) return Formatter.format(value)
	if (open.has(value)) return "[Circular]"
	open.add(value)
	const text = Arr.isArray(value)
		? `[${Arr.join(
				Arr.map(value, (v) => render(v, open)),
				", ",
			)}]`
		: `{ ${Arr.join(
				Arr.map(Rec.toEntries(value), ([key, v]) => `${key}: ${render(v, open)}`),
				", ",
			)} }`
	open.delete(value)
	return text
}
