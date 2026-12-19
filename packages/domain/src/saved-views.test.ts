import { describe, expect, it } from "vitest"
import { Schema, String as Str } from "effect"
import { SavedViewState } from "./saved-views"

const accepts = Schema.is(SavedViewState)
const parseJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json))

describe("SavedViewState", () => {
	it("refuses a state nested deeper than a search param ever is, whatever the stack allows", () => {
		const nested = (depth: number) =>
			parseJson(`${Str.repeat(depth)("[")}"leaf"${Str.repeat(depth)("]")}`)
		expect(accepts({ search: { filter: nested(7) } })).toBe(true)
		expect(accepts({ search: { filter: nested(9) } })).toBe(false)
		expect(accepts({ search: { filter: nested(20_000) } })).toBe(false)
	})
})
