/** Shared Effect arbitraries. This entry point also works outside a Vitest worker. */
import { BigInt as Big, Arbitrary, Array as Arr, Number as Num, Option, Record as Rec, Schema } from "effect"
import type { Arbitrary as Arb } from "effect/Arbitrary"

export { all, Constant, filter, flatMap, map, schema, type Arbitrary } from "effect/Arbitrary"
export { assert, assertAsync, sample } from "./Property"

export const int = (minimum: number, maximum: number) =>
	Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum, maximum })))
export const integer = int(-2147483648, 2147483647)
export const natural = int(0, 2147483647)
export const boolean = Arbitrary.schema(Schema.Boolean)
export const number = Arbitrary.schema(Schema.Number)
export const finite = Arbitrary.schema(Schema.Finite)
export const bigint = Arbitrary.schema(Schema.BigInt)
export const int64 = Arbitrary.schema(
	Schema.BigInt.check(Schema.isBetweenBigInt({ minimum: -(2n ** 63n), maximum: Big.decrement(2n ** 63n) })),
)
export const unsigned63 = Arbitrary.schema(
	Schema.BigInt.check(Schema.isBetweenBigInt({ minimum: 0n, maximum: Big.decrement(2n ** 63n) })),
)
export const between = (minimum: number, maximum: number, options?: { readonly excludeMax: boolean }) =>
	Arbitrary.schema(
		Schema.Finite.check(Schema.isBetween({ minimum, maximum, exclusiveMaximum: options?.excludeMax })),
	)
export const date = (minimum: Date, maximum: Date) =>
	Arbitrary.schema(Schema.Date.check(Schema.isBetweenDate({ minimum, maximum })))

/** Pick an element, shrinking toward the first. */
export const pick = <const A>(values: readonly A[]): Arb<A> => {
	if (values.length === 0) throw new RangeError("Gen.pick requires at least one choice")
	return Arbitrary.map(int(0, Num.decrement(values.length)), (index) =>
		Option.getOrThrow(Arr.get(values, index)),
	)
}

type Value<G> = G extends Arb<infer A> ? A : never
export const oneOf = <G extends Arr.NonEmptyReadonlyArray<Arb<unknown>>>(
	...items: G
): Arb<Value<G[number]>> => Arbitrary.flatMap(pick(items), (item) => item as Arb<Value<G[number]>>)

type Weighted = { readonly arbitrary: Arb<unknown>; readonly weight: number }
const weightSlots = 1_000_000
/** Pick a branch with probability proportional to its weight, rounded to millionths, shrinking
 * toward the first positive branch. Every positive weight gets at least one millionth, so tiny
 * weights beside a huge one are over-weighted up to that floor. A zero weight is never picked. */
export const weighted = <G extends Arr.NonEmptyReadonlyArray<Weighted>>(
	...items: G
): Arb<Value<G[number]["arbitrary"]>> => {
	if (!Arr.every(items, ({ weight }) => Number.isFinite(weight) && weight >= 0))
		throw new RangeError("Gen.weighted requires finite, non-negative weights")
	const positive = Arr.filter(items, ({ weight }) => weight > 0)
	const total = Arr.reduce(positive, 0, (sum, { weight }) => Num.sum(sum, weight))
	if (!(total > 0) || !Number.isFinite(total))
		throw new RangeError("Gen.weighted requires at least one positive weight and a finite total")
	// Dividing before scaling keeps tiny (even subnormal) weights in proportion.
	const slots = Arr.map(positive, ({ weight }) =>
		Num.max(1, Num.round(Num.multiply(Num.divideUnsafe(weight, total), weightSlots), 0)),
	)
	const bounds = Arr.scan(slots, 0, Num.sum).slice(1)
	const choose = (step: number) => {
		const index = Option.getOrElse(
			Arr.findFirstIndex(bounds, (bound) => step < bound),
			() => Num.decrement(positive.length),
		)
		return Option.getOrThrow(Arr.get(positive, index)).arbitrary
	}
	const size = Option.getOrElse(Arr.last(bounds), () => 1)
	const draw = int(0, Num.decrement(size))
	// The sum of independent draws, mod size, is uniform unless every draw was edge-biased.
	const step = Arbitrary.map(Arbitrary.all([draw, draw, draw]), ([a, b, c]) =>
		Num.remainder(Num.sum(Num.sum(a, b), c), size),
	)
	return Arbitrary.flatMap(step, (s) => choose(s) as Arb<Value<G[number]["arbitrary"]>>)
}

export const option = <A>(item: Arb<A>) => oneOf(Arbitrary.Constant(null), item)
export const optional = <A>(item: Arb<A>) => oneOf(Arbitrary.Constant(undefined), item)

/** Build nested values bottom-up. Sharing the previous level keeps construction linear in depth. */
export const recursive = <A>(leaf: Arb<A>, depth: number, branch: (child: Arb<A>) => Arb<A>) => {
	let result = leaf
	for (let i = 0; i < depth; i = Num.increment(i)) result = branch(result)
	return result
}

/** Effect's default size stops at ten. Also draw from the full declared range so long
 * histories, large payloads and boundary lengths are reachable without inflating nested data. */
export const array = <A>(item: Arb<A>, options: Arbitrary.ArrayOptions = {}) => {
	const small = Arbitrary.array(item, options)
	const { minLength = 0, maxLength } = options
	if (maxLength === undefined || maxLength <= 10 || minLength === maxLength) return small
	const full = Arbitrary.flatMap(int(minLength, maxLength), (length) =>
		Arbitrary.array(item, { minLength: length, maxLength: length }),
	)
	return oneOf(small, full)
}

export const uniqueArray = <A>(
	item: Arb<A>,
	options: Arbitrary.ArrayOptions & { readonly selector?: (value: A) => PropertyKey } = {},
): Arb<ReadonlyArray<A>> =>
	Arbitrary.filter(
		Arbitrary.map(array(item, options), (values) => {
			const seen = new Set<unknown>()
			return Arr.filter(values, (value) => {
				const key = options.selector === undefined ? value : options.selector(value)
				if (seen.has(key)) return false
				seen.add(key)
				return true
			})
		}),
		(values) => values.length >= (options.minLength ?? 0),
	)

export const dictionary = <A>(
	key: Arb<string>,
	value: Arb<A>,
	options?: { minKeys?: number; maxKeys?: number },
) =>
	Arbitrary.map(
		uniqueArray(Arbitrary.all([key, value]), {
			minLength: options?.minKeys ?? 0,
			maxLength: options?.maxKeys ?? 10,
			selector: ([k]) => k,
		}),
		(pairs) => Rec.fromEntries(pairs),
	)

/** Sample presence separately so an absent member differs from a present undefined. */
export const partial = <G extends Record<string, Arb<unknown>>, const K extends keyof G = never>(
	fields: G,
	required: readonly K[] = [],
) => {
	type Row = { [P in keyof G]: Value<G[P]> }
	const entries = Arr.map(Rec.toEntries(fields), ([key, field]) =>
		Arbitrary.flatMap(boolean, (present) =>
			present || Arr.some(required, (k) => k === key)
				? Arbitrary.map(field, (value) => [[key, value] as const])
				: Arbitrary.Constant<Array<readonly [string, unknown]>>([]),
		),
	)
	return Arbitrary.map(
		Arbitrary.all(entries),
		(pairs) => Rec.fromEntries(Arr.flatten(pairs)) as Partial<Row> & Pick<Row, K>,
	)
}

export const matching = (pattern: RegExp) => Arbitrary.schema(Schema.String.check(Schema.isPattern(pattern)))
export const uuid = Arbitrary.schema(Schema.String.check(Schema.isUUID()))
export const jsonValue = Arbitrary.schema(Schema.Json)
export const json = Arbitrary.map(jsonValue, Schema.encodeSync(Schema.fromJsonString(Schema.Json)))

const ascii = Arbitrary.map(int(32, 126), (n) => String.fromCharCode(n))
export const text = ({
	unit = ascii,
	...bounds
}: Arbitrary.ArrayOptions & { readonly unit?: Arb<string> } = {}) =>
	Arbitrary.map(array(unit, bounds), (chars) => Arr.join(chars, ""))

const unicode = oneOf(
	ascii,
	pick(["é", "e\u0301", "👩‍💻", "😀", "\n", "\u0000"]),
	Arbitrary.map(oneOf(int(0, 0xd7ff), int(0xe000, 0x10ffff)), (n) => String.fromCodePoint(n)),
)
const binary = oneOf(
	unicode,
	Arbitrary.map(int(0, 0xffff), (n) => String.fromCharCode(n)),
	Arbitrary.map(int(0xd800, 0xdfff), (n) => String.fromCharCode(n)),
)
export const binaryText = (maxLength = 32) => text({ unit: binary, maxLength })
export const unicodeText = (maxLength = 32) =>
	Arbitrary.flatMap(int(0, maxLength), (length) =>
		text({ unit: unicode, minLength: length, maxLength: length }),
	)
export const bytes = ({ minLength = 0, maxLength = 256 }: Arbitrary.ArrayOptions) =>
	Arbitrary.flatMap(int(minLength, maxLength), (length) =>
		Arbitrary.map(Arbitrary.array(int(0, 255), { minLength: length, maxLength: length }), (values) =>
			Uint8Array.from(values),
		),
	)

export const domain = matching(/^([a-z][a-z0-9]{0,10}\.){1,4}[a-z]{2,8}$/)
export const ipV4 = Arbitrary.map(Arbitrary.array(int(0, 255), { minLength: 4, maxLength: 4 }), (parts) =>
	Arr.join(Arr.map(parts, String), "."),
)
export const webPath = Arbitrary.map(
	Arbitrary.all([pick(["http", "https"]), domain, text()]),
	([scheme, host, path]) => `${scheme}://${host}/${encodeURIComponent(path)}`,
)
export const webUrl = Arbitrary.map(
	Arbitrary.all([webPath, optional(text()), optional(text())]),
	([url, query, hash]) =>
		`${url}${query === undefined ? "" : `?q=${encodeURIComponent(query)}`}${hash === undefined ? "" : `#${encodeURIComponent(hash)}`}`,
)

/** Values outside JSON that a browser SDK can receive from untyped JavaScript callers. */
export const unknownValue: Arb<unknown> = oneOf(
	jsonValue,
	binaryText(),
	boolean,
	number,
	bigint,
	Arbitrary.Constant(undefined),
	Arbitrary.schema(Schema.Date),
	bytes({ maxLength: 32 }),
	Arbitrary.map(jsonValue, (value) => Object(value) as object),
	Arbitrary.map(jsonValue, (value) => new Map([["key", value]])),
	Arbitrary.map(jsonValue, (value) => new Set([value])),
	Arbitrary.map(jsonValue, (value) => Object.assign(Object.create(null) as object, { value })),
	Arbitrary.map(jsonValue, (value) => {
		const sparse: Schema.Json[] = []
		sparse[1] = value
		return sparse
	}),
)
