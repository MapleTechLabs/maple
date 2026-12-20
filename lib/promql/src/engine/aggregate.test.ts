import { Result } from "effect"
import { describe, expect, it } from "vitest"
import type { AggregateOp } from "../ast"
import { aggregate } from "./aggregate"
import type { InstantVector, Labels } from "./types"

const T = 5_000
const s = (labels: Labels, value: number) => ({ labels, value, t: 0 })
const input = [
	s({ __name__: "m", job: "a", i: "1" }, 1),
	s({ __name__: "m", job: "a", i: "2" }, 3),
	s({ __name__: "m", job: "b", i: "1" }, 10),
]
const run = (
	op: AggregateOp,
	vector: InstantVector,
	grouping: ReadonlyArray<string> = [],
	without = false,
	param?: number | string,
) => aggregate(op, vector, { grouping, without, param, evalTimeMs: T })
const values = (op: AggregateOp, vector: InstantVector, param?: number | string) =>
	Result.getOrThrow(run(op, vector, [], false, param)).map((x) => x.value)

describe("aggregate operators", () => {
	const v = (...xs: number[]) => xs.map((x, i) => s({ i: String(i) }, x))

	it("sum, avg, group, min and max", () => {
		expect.soft(values("sum", v(1, 2, 3.5))).toEqual([6.5])
		expect.soft(values("avg", v(1, 2, 3, 4))).toEqual([2.5])
		expect.soft(values("group", v(7, 9))).toEqual([1])
		expect.soft(values("min", v(Number.NaN, 4, 2))).toEqual([2]) // NaN only wins when every value is NaN
		expect.soft(values("max", v(Number.NaN, Number.NaN))).toEqual([Number.NaN])

		// avg switches to an incremental mean instead of overflowing
		expect.soft(values("avg", v(Number.MAX_VALUE, Number.MAX_VALUE))).toEqual([Number.MAX_VALUE])
		expect.soft(values("avg", v(Infinity, 1))).toEqual([Infinity])
		expect.soft(values("avg", v(Infinity, -Infinity))).toEqual([Number.NaN])

		// stdvar and stddev are population statistics
		expect.soft(values("stdvar", v(2, 4, 4, 4, 5, 5, 7, 9))).toEqual([4])
		expect.soft(values("stddev", v(2, 4, 4, 4, 5, 5, 7, 9))).toEqual([2])
		expect.soft(values("stddev", v(1, Infinity))).toEqual([Number.NaN])
	})
})

describe("topk and bottomk", () => {
	const v = [s({ i: "a" }, 5), s({ i: "b" }, Number.NaN), s({ i: "c" }, 1), s({ i: "d" }, 9)]
	const ids = (r: ReturnType<typeof run>) => Result.getOrThrow(r).map((x) => x.labels.i)

	it("keep full labels, order best first and rank NaN last", () => {
		expect.soft(ids(run("topk", v, [], false, 2))).toEqual(["d", "a"])
		expect.soft(ids(run("bottomk", v, [], false, 2))).toEqual(["c", "a"])
		expect.soft(ids(run("topk", v, [], false, 10))).toEqual(["d", "a", "c", "b"])

		// truncate k, return nothing for k < 1 and fail on NaN
		expect.soft(ids(run("topk", v, [], false, 1.9))).toEqual(["d"])
		expect.soft(ids(run("topk", v, [], false, 0))).toEqual([])
		const nan = run("topk", v, [], false, Number.NaN)
		expect.soft(Result.isFailure(nan) && nan.failure.message).toBe("Parameter value is NaN")
	})
})

it("count_values", () => {
	// counts per formatted value and keeps grouping labels
	const v = [s({ job: "a" }, 1), s({ job: "a" }, 1), s({ job: "b" }, 0.5)]
	expect.soft(Result.getOrThrow(run("count_values", v, ["job"], false, "val"))).toEqual([
		{ labels: { job: "a", val: "1" }, value: 2, t: T },
		{ labels: { job: "b", val: "0.5" }, value: 1, t: T },
	])

	// fails on an invalid label name
	const r = run("count_values", [s({}, 1)], [], false, "")
	expect.soft(Result.isFailure(r) && r.failure.message).toBe('invalid label name ""')
})

describe("limitk and limit_ratio", () => {
	const ids = (op: AggregateOp, param: number, grouping: ReadonlyArray<string> = []) =>
		Result.getOrThrow(run(op, input, grouping, false, param)).map(
			(x) => `${x.labels.i ?? ""}${x.labels.job ?? ""}`,
		)

	it("limitk keeps the first k series of each group with their labels", () => {
		expect.soft(ids("limitk", 1)).toEqual(["1a"])
		expect.soft(ids("limitk", 1, ["job"])).toEqual(["1a", "1b"])
		expect.soft(ids("limitk", 0)).toEqual([])
		expect
			.soft(Result.getOrThrow(run("limitk", input, [], false, 5)))
			.toEqual(input.map((x) => ({ ...x, t: T })))

		// limit_ratio splits the series by label hash: r and r - 1 are complements
		const many = Array.from({ length: 200 }, (_, i) => s({ __name__: "m", i: String(i) }, i))
		const kept = (r: number) =>
			Result.getOrThrow(run("limit_ratio", many, [], false, r)).map((x) => x.value)
		const half = kept(0.5)
		const rest = kept(-0.5)
		expect.soft(half.length).toBeGreaterThan(70)
		expect.soft(half.length).toBeLessThan(130)
		expect.soft([...half, ...rest].sort((a, b) => a - b)).toEqual(many.map((x) => x.value))
		expect.soft(kept(1)).toHaveLength(200)
		expect.soft(kept(7)).toHaveLength(200)
		expect.soft(kept(0)).toEqual([])

		// limit_ratio fails on a NaN ratio
		const r = run("limit_ratio", input, [], false, Number.NaN)
		expect.soft(Result.isFailure(r) && r.failure.message).toBe("Ratio value is NaN")
	})
})
