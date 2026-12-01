import { assert } from "@effect/vitest"

/** The value, failing the test when it is `undefined` (an index or key a test expects to be there). */
export const defined = <A>(value: A | undefined, message?: string): A => {
	assert.isDefined(value, message)
	return value
}
