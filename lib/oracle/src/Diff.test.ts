import { describe, expect, it } from "@effect/vitest"
import { Option } from "effect"
import { firstDifference, near, show } from "./Diff"

interface Loop {
	readonly name: string
	self?: Loop
}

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

	it("never throws: cycles print as [Circular], a throwing getter as <unprintable>", () => {
		const loop: Loop = { name: "loop" }
		loop.self = loop
		expect(show(loop)).toBe(`{ name: "loop", self: [Circular] }`)
		const shared = [1]
		expect(show({ a: shared, b: shared })).toBe("{ a: [1], b: [1] }")
		const hostile = Object.defineProperty({}, "x", {
			enumerable: true,
			get: () => {
				throw new Error("no")
			},
		})
		expect(show(hostile)).toBe("<unprintable>")
	})
})

describe("near", () => {
	it("holds numbers within the relative tolerance equal, and nothing else", () => {
		const same = near(1e-6)
		expect(Option.isNone(firstDifference({ v: 0.1 + 0.2 }, { v: 0.3 }, same))).toBe(true)
		expect(Option.isSome(firstDifference({ v: 1.001 }, { v: 1 }, same))).toBe(true)
		expect(Option.isSome(firstDifference({ v: "1" }, { v: 1 }, same))).toBe(true)
		expect(Option.isSome(firstDifference({ v: Number.NaN }, { v: 0 }, same))).toBe(true)
	})
})
