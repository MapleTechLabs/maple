import { Result } from "effect"
import { describe, expect, it } from "vitest"
import { instantFunction, natsortLess } from "./instant-functions"
import type { InstantVector, Labels } from "./types"

const T = 9_000
const s = (labels: Labels, value: number, t = 0) => ({ labels, value, t })
const call = (func: string, vector: InstantVector, params: ReadonlyArray<number | string> = []) =>
	instantFunction(func, vector, params, T)
const values = (func: string, xs: ReadonlyArray<number>, params: ReadonlyArray<number | string> = []) =>
	Result.getOrThrow(
		call(
			func,
			xs.map((x, i) => s({ i: String(i) }, x)),
			params,
		),
	).map((x) => x.value)
const errorOf = (r: ReturnType<typeof call>) => (Result.isFailure(r) ? r.failure.message : "succeeded")

it("math functions", () => {
	// drop __name__ and apply the float function
	expect
		.soft(Result.getOrThrow(call("abs", [s({ __name__: "m", a: "1" }, -2)])))
		.toEqual([{ labels: { a: "1" }, value: 2, t: T }])
	expect.soft(values("sgn", [-3, 0, 4])).toEqual([-1, 0, 1])
	expect.soft(values("deg", [Math.PI])).toEqual([180])
	expect.soft(values("ln", [-1])).toEqual([Number.NaN])

	// round uses floor(v*inv + 0.5)/inv, so halves round up
	expect.soft(values("round", [2.5, -2.5, 1.24])).toEqual([3, -2, 1])
	expect.soft(values("round", [1.26, 7], [0.5])).toEqual([1.5, 7])
	expect.soft(values("round", [1], [0])).toEqual([Number.NaN])
	expect.soft(values("round", [1], [Infinity])).toEqual([Number.NaN])

	// clamp, clamp_min and clamp_max
	expect.soft(values("clamp", [-5, 5, 50], [0, 10])).toEqual([0, 5, 10])
	expect.soft(values("clamp", [1, 2], [10, 0])).toEqual([])
	expect.soft(values("clamp_min", [1, 7], [5])).toEqual([5, 7])
	expect.soft(values("clamp_max", [1, 7], [5])).toEqual([1, 5])
})

describe("date functions", () => {
	it("compute dates past JavaScript Date's range, as Prometheus 3.5 returns them", () => {
		const read = (func: string) => values(func, [1e13])[0]
		expect(
			["year", "month", "day_of_month", "day_of_week", "day_of_year", "days_in_month"].map(read),
		).toEqual([318857, 5, 20, 0, 140, 31])
		expect(values("year", [-1e13])).toEqual([-314918])
		expect(values("day_of_year", [-1e13])).toEqual([225])
		expect(values("year", [1e19, Number.POSITIVE_INFINITY, Number.NaN])).toEqual([
			292277026596, 292277026596, 1970,
		])
		expect(values("day_of_year", [1735603200])).toEqual([366])
	})
})

describe("label_replace and label_join", () => {
	const v = [s({ __name__: "up", service: "api-server", zone: "eu" }, 1)]

	it("expands $1 and ${name} from an anchored match and keeps the name", () => {
		const r = Result.getOrThrow(
			call("label_replace", v, ["short", "$1-${rest}", "service", "(\\w+)-(?P<rest>.*)"]),
		)
		expect.soft(r[0]?.labels).toEqual({
			__name__: "up",
			service: "api-server",
			zone: "eu",
			short: "api-server",
		})

		// reports invalid regexes and label names like Prometheus
		expect
			.soft(errorOf(call("label_replace", v, ["dst", "", "src", "("])))
			.toBe("invalid regular expression in label_replace(): (")
		expect
			.soft(errorOf(call("label_replace", v, ["", "", "src", ".*"])))
			.toBe("invalid destination label name in label_replace(): ")
	})
})

describe("sorting", () => {
	const v = [s({ i: "a10" }, 3), s({ i: "a9" }, Number.NaN), s({ i: "b" }, 1), s({ i: "a2" }, 2)]
	const ids = (r: ReturnType<typeof call>) => Result.getOrThrow(r).map((x) => x.labels.i)

	it("sort and sort_desc put NaN last and sort_by_label uses natural ordering", () => {
		expect.soft(ids(call("sort", v))).toEqual(["b", "a2", "a10", "a9"])
		expect.soft(ids(call("sort_desc", v))).toEqual(["a10", "a2", "b", "a9"])

		expect.soft(ids(call("sort_by_label", v, ["i"]))).toEqual(["a2", "a9", "a10", "b"])
		expect.soft(ids(call("sort_by_label_desc", v, ["i"]))).toEqual(["b", "a10", "a9", "a2"])
		expect.soft(natsortLess("x2", "x10")).toBe(true)
		expect.soft(natsortLess("x10", "x2")).toBe(false)
	})
})
