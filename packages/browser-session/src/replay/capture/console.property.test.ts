import * as Gen from "@maple/oracle/gen"
import { describe, expect, it } from "vitest"
import { boundedStringify, formatArgs } from "./console"

interface Cyclic {
	inner: unknown
	self?: Cyclic
}

/** Values a page might log, getters and throwing proxies included. */
const hostile: Gen.Arbitrary<unknown> = Gen.recursive(Gen.unknownValue, 4, (child) =>
	Gen.oneOf(
		Gen.unknownValue,
		Gen.dictionary(Gen.text(), child, { maxKeys: 8 }),
		Gen.array(child, { maxLength: 8 }),
		Gen.map(child, (inner) => {
			const withGetter = { inner }
			Object.defineProperty(withGetter, "boom", {
				enumerable: true,
				get: () => {
					throw new Error("getter ran")
				},
			})
			return withGetter
		}),
		Gen.Constant(
			new Proxy(
				{},
				{
					ownKeys: () => {
						throw new Error("trap")
					},
				},
			),
		),
		Gen.map(child, (inner) => {
			const cyclic: Cyclic = { inner }
			cyclic.self = cyclic
			return cyclic
		}),
	),
)

describe("console formatting", () => {
	it("never throws, never runs a getter, and stays within the message cap", () => {
		Gen.assert(
			Gen.array(hostile, { maxLength: 6 }),
			(args) => {
				const message = formatArgs(args)
				expect(message.length).toBeLessThanOrEqual(2_001)
				expect(message).not.toContain("getter ran")
			},
			{ runs: 300 },
		)
	})

	it("stops near its budget however large the value", () => {
		Gen.assert(
			Gen.all([hostile, Gen.int(0, 500)]),
			([value, budget]) => {
				// Past the budget only the brackets of the containers still open are written.
				expect(boundedStringify(value, budget).length).toBeLessThanOrEqual(budget + 40)
			},
			{ runs: 300 },
		)
	})

	it("bounds a very wide or very long value", () => {
		const wide = Object.fromEntries(Array.from({ length: 100_000 }, (_, index) => [`key${index}`, index]))
		expect(
			formatArgs([wide, Array.from({ length: 100_000 }, () => "x".repeat(50))]).length,
		).toBeLessThanOrEqual(2_001)
	})
})
