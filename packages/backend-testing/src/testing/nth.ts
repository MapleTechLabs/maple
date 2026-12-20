import { Number as Num, Array as Arr, Option } from "effect"

/** The element at `index` (negative counts from the end); fails the test when there is none. */
export const nth = <A>(items: ReadonlyArray<A>, index: number): A =>
	Option.getOrThrow(Arr.get(items, index < 0 ? Num.sum(items.length, index) : index))
