import { assert } from "vitest"

/** The item at `index`, failing the test when the array is shorter. */
export const at = <A>(items: ReadonlyArray<A>, index: number): A => {
	const item = items[index]
	assert.isDefined(item, `expected an item at index ${index} of ${items.length}`)
	return item
}

/** The value under `key`, failing the test when the record lacks it. */
export const entry = <A>(record: Readonly<Record<string, A>>, key: string): A => {
	const value = record[key]
	assert.isDefined(value, `expected a value under "${key}"`)
	return value
}
