import { describe, expect, it } from "@effect/vitest"
import { Option } from "effect"
import { firstDifference, near, show } from "./Diff"

interface Loop {
	readonly name: string
	self?: Loop
}

describe("show", () => {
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
