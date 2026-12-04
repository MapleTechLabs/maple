import { describe, expect, it } from "@effect/vitest"
import { Option } from "effect"
import { firstDifference, show } from "./Diff"

describe("firstDifference", () => {
	it("finds the first differing member, depth first, with its path", () => {
		const actual = {
			shifts: [
				{ userId: "ana", endMs: 5 },
				{ userId: "ben", endMs: 9 },
			],
		}
		const expected = {
			shifts: [
				{ userId: "ana", endMs: 5 },
				{ userId: "ben", endMs: 8 },
			],
		}
		expect(firstDifference(actual, expected)).toEqual(
			Option.some({ path: ".shifts[1].endMs", actual: 9, expected: 8 }),
		)
	})

	it("tells -0 from 0 and holds NaN equal to itself", () => {
		expect(Option.isSome(firstDifference({ v: -0 }, { v: 0 }))).toBe(true)
		expect(Option.isNone(firstDifference([Number.NaN], [Number.NaN]))).toBe(true)
	})

	it("reports a member one side lacks", () => {
		expect(firstDifference([1], [1, 2])).toEqual(
			Option.some({ path: "[1]", actual: "<missing>", expected: 2 }),
		)
		expect(firstDifference({ a: 1 }, { a: 1, b: undefined })).toEqual(
			Option.some({ path: ".b", actual: "<missing>", expected: undefined }),
		)
	})

	it("agrees on equal structures", () => {
		expect(
			Option.isNone(firstDifference({ a: [1, { b: "x" }], c: null }, { a: [1, { b: "x" }], c: null })),
		).toBe(true)
	})
})

describe("show", () => {
	it("keeps -0 and the non-finite numbers", () => {
		expect(show({ a: -0, b: [Number.NaN, Infinity] })).toBe("{ a: -0, b: [NaN, Infinity] }")
	})
})
