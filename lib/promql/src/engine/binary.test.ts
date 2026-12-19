import { Result } from "effect"
import { describe, expect, it } from "vitest"
import type { VectorMatching } from "../ast"
import { scalarBinary, vectorScalarBinary, vectorVectorBinary } from "./binary"
import type { InstantVector, Labels } from "./types"

const T = 1_000
const s = (labels: Labels, value: number) => ({ labels, value, t: 0 })
const ok = (result: Result.Result<InstantVector, { readonly message: string }>): InstantVector =>
	Result.getOrThrow(result)
const errorOf = (result: Result.Result<InstantVector, { readonly message: string }>): string =>
	Result.isFailure(result) ? result.failure.message : "succeeded"
const on = (labels: ReadonlyArray<string>, extra: Partial<VectorMatching> = {}): VectorMatching => ({
	card: "one-to-one",
	on: true,
	labels,
	include: [],
	...extra,
})

describe("scalarBinary", () => {
	it("follows Go float semantics for %, / and ^", () => {
		expect(scalarBinary("%", -7, 3, false)).toBe(-1) // math.Mod keeps the dividend's sign
		expect(scalarBinary("%", 5, 0, false)).toBeNaN()
		expect(scalarBinary("%", 0.3, 0.1, false)).toBe(0.09999999999999998)
		expect(scalarBinary("%", 5, Infinity, false)).toBe(5)
		expect(scalarBinary("/", 1, -0, false)).toBe(-Infinity)
		expect(scalarBinary("/", 1, 0, false)).toBe(Infinity)
		expect(scalarBinary("/", 0, 0, false)).toBeNaN()
		expect(scalarBinary("^", 1, Number.NaN, false)).toBe(1) // math.Pow(1, y) = 1
		expect(scalarBinary("^", -1, Infinity, false)).toBe(1)
		expect(scalarBinary("atan2", 1, 1, false)).toBeCloseTo(Math.PI / 4)
	})
})

describe("vectorScalarBinary", () => {
	const v = [s({ __name__: "m", a: "1" }, 1), s({ __name__: "m", a: "2" }, 5)]

	it("filter comparisons keep the vector sample, name and value, even with the scalar on the left", () => {
		expect(vectorScalarBinary(">", v, 2, false, false, T)).toEqual([
			{ labels: { __name__: "m", a: "2" }, value: 5, t: T },
		])
		// 2 < m keeps m's samples above 2, with m's own value.
		expect(vectorScalarBinary("<", v, 2, true, false, T)).toEqual([
			{ labels: { __name__: "m", a: "2" }, value: 5, t: T },
		])
	})
})

describe("vectorVectorBinary", () => {
	const lhs = [s({ __name__: "a", job: "x", i: "1" }, 10), s({ __name__: "a", job: "y", i: "1" }, 20)]
	const rhs = [s({ __name__: "b", job: "x", i: "1" }, 2), s({ __name__: "b", job: "z", i: "1" }, 3)]

	it("fails on duplicate series on the one side with Prometheus' message and set operators match by signature", () => {
		const dupRhs = [s({ job: "x", i: "1" }, 1), s({ job: "x", i: "2" }, 2)]
		expect
			.soft(errorOf(vectorVectorBinary("+", lhs, dupRhs, on(["job"]), false, T)))
			.toBe(
				'found duplicate series for the match group {job="x"} on the right hand-side of the operation: ' +
					'[{i="1", job="x"}, {i="2", job="x"}];many-to-many matching not allowed: matching labels must be unique on one side',
			)

		const names = (v: InstantVector) => v.map((x) => `${x.labels.__name__}/${x.labels.job}`)
		expect.soft(names(ok(vectorVectorBinary("and", lhs, rhs, undefined, false, T)))).toEqual(["a/x"])
		expect.soft(names(ok(vectorVectorBinary("unless", lhs, rhs, undefined, false, T)))).toEqual(["a/y"])
		expect
			.soft(names(ok(vectorVectorBinary("or", lhs, rhs, undefined, false, T))))
			.toEqual(["a/x", "a/y", "b/z"])
		expect
			.soft(
				names(
					ok(
						vectorVectorBinary(
							"and",
							lhs,
							rhs,
							{ card: "many-to-many", on: true, labels: ["i"], include: [] },
							false,
							T,
						),
					),
				),
			)
			.toEqual(["a/x", "a/y"])
	})
})
