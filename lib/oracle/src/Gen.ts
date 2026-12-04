/**
 * The generators an oracle's histories are built from, on top of Effect's `Arbitrary`
 * (which derives from Schema, shrinks, and composes with `map` / `flatMap` / `all` / `array`).
 * These fill the gaps it leaves: integer ranges, picks, choices and options.
 */
import { Arbitrary, Array as Arr, Option, Schema } from "effect"

export type { Arbitrary } from "effect"

/** Integers from `min` to `max`, both included. Shrinks toward zero (or the bound nearest it). */
export const int = (min: number, max: number): Arbitrary.Arbitrary<number> =>
	Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum: min, maximum: max })))

/** One of the given values. Shrinks toward the first. */
export const pick = <const A extends Arr.NonEmptyReadonlyArray<string | number | boolean | null>>(
	values: A,
): Arbitrary.Arbitrary<A[number]> =>
	Arbitrary.map(int(0, values.length - 1), (index) => pickAt(values, index))

/** A value from one of the arbitraries, each chosen equally often. Shrinks toward the first. */
export const oneOf = <A>(
	...arbitraries: Arr.NonEmptyReadonlyArray<Arbitrary.Arbitrary<A>>
): Arbitrary.Arbitrary<A> =>
	Arbitrary.flatMap(int(0, arbitraries.length - 1), (index) => pickAt(arbitraries, index))

/** `null`, or a value. Shrinks toward `null`. */
export const option = <A>(arbitrary: Arbitrary.Arbitrary<A>): Arbitrary.Arbitrary<A | null> =>
	oneOf<A | null>(Arbitrary.Constant(null), arbitrary)

/** Arrays without repeats (first occurrence kept), so `maxLength` bounds the result. */
export const uniqueArray = <A>(
	item: Arbitrary.Arbitrary<A>,
	options?: Arbitrary.ArrayOptions,
): Arbitrary.Arbitrary<ReadonlyArray<A>> =>
	Arbitrary.filter(
		Arbitrary.map(Arbitrary.array(item, options), (values) => Arr.dedupe(values)),
		(values) => values.length >= (options?.minLength ?? 0),
	)

/** The index always comes from `int(0, length - 1)`, so the slot exists. */
const pickAt = <A>(values: ReadonlyArray<A>, index: number): A => Option.getOrThrow(Arr.get(values, index))
