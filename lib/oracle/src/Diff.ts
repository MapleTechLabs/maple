/**
 * Where two observations first disagree. Arrays and plain records compare member by member,
 * everything else with `Object.is`, so -0 differs from 0 and NaN equals NaN (Effect's `Equal`
 * treats -0 and 0 as one, which hides exactly the edges an oracle is for).
 */
import { Array as Arr, Formatter, Option, Predicate, Record as Rec, String as Str } from "effect"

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

/** The first place `actual` and `expected` differ, depth first, or none when they agree everywhere. */
export const firstDifference = (actual: unknown, expected: unknown, path = ""): Option.Option<Difference> => {
	if (Arr.isArray(actual) && Arr.isArray(expected)) {
		const length = Math.max(actual.length, expected.length)
		if (length === 0) return Option.none()
		return Arr.findFirst(Arr.range(0, length - 1), (index) => {
			const at = `${path}[${index}]`
			const a = Arr.get(actual, index)
			const e = Arr.get(expected, index)
			return Option.isSome(a) && Option.isSome(e)
				? firstDifference(a.value, e.value, at)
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
				? firstDifference(a.value, e.value, at)
				: Option.some({
						path: at,
						actual: Option.getOrElse(a, () => MISSING),
						expected: Option.getOrElse(e, () => MISSING),
					})
		})
	}
	return Object.is(actual, expected) ? Option.none() : Option.some({ path, actual, expected })
}

/** A value for a failure message, -0 kept, cut at 600 characters. */
export const show = (value: unknown): string => {
	const text = render(value)
	return text.length > 600 ? `${Str.slice(text, 0, 600)}…` : text
}

const render = (value: unknown): string => {
	if (typeof value === "number") return Object.is(value, -0) ? "-0" : String(value)
	if (Arr.isArray(value)) return `[${Arr.join(Arr.map(value, render), ", ")}]`
	if (isPlain(value)) {
		return `{ ${Arr.join(
			Arr.map(Rec.toEntries(value), ([key, v]) => `${key}: ${render(v)}`),
			", ",
		)} }`
	}
	return Formatter.format(value)
}
