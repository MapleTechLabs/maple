import { Number as Num, Array as Arr, Result, String as Str } from "effect"
import { describe, expect, it } from "vitest"
import { buildDataset, DATA_END_MS, DATA_START_MS } from "../../scripts/compliance/dataset"
import { parse } from "../parser"
import {
	evaluate,
	memorySource,
	type QueryParams,
	type QueryResult,
	runQuery,
	type SelectorData,
	type SelectorRequest,
} from "./index"

const dataset = buildDataset()
const bucketed = memorySource(dataset)
const raw = (request: SelectorRequest) => bucketed({ ...request, widthMs: 0, needsValues: true })

const run = (query: string, params: QueryParams, source = bucketed) => {
	const result = runQuery(query, params, source)
	if (Result.isFailure(result)) throw new Error(`${query}: ${result.failure.message}`)
	return result.success
}

const flatten = (result: QueryResult): Array<[string, number, number]> => {
	switch (result.resultType) {
		case "scalar":
			return [["", result.result.t, result.result.v]]
		case "string":
			return []
		case "vector":
			return result.result.map((s) => [JSON.stringify(s.labels), s.t, s.value])
		case "matrix":
			return result.result.flatMap((s) =>
				s.points.map((p): [string, number, number] => [JSON.stringify(s.labels), p.t, p.v]),
			)
	}
}

/** The first point where two results differ, or undefined. */
const mismatch = (
	a: Array<[string, number, number]>,
	b: Array<[string, number, number]>,
): string | undefined => {
	if (a.length !== b.length) return `${a.length} points vs ${b.length}`
	for (const [i, [k, t, v]] of a.entries()) {
		const other = b[i]
		if (other === undefined || other[0] !== k || other[1] !== t) return `point ${i} is ${k}@${t}`
		const w = other[2]
		const equal =
			(Number.isNaN(v) && Number.isNaN(w)) ||
			v === w ||
			(Number.isFinite(v) &&
				Number.isFinite(w) &&
				Math.abs(v - w) <= 1e-9 * Num.ReducerMax.combineAll([1, Math.abs(v), Math.abs(w)]))
		if (!equal) return `${k}@${t}: ${v} vs ${w}`
	}
	return undefined
}

describe("bucketed evaluation matches raw samples", () => {
	const range = { startMs: DATA_START_MS + 1800_000, endMs: DATA_END_MS - 600_000, stepMs: 60_000 }
	const instant = { startMs: DATA_START_MS + 3600_000, endMs: DATA_START_MS + 3600_000, stepMs: 0 }
	// Exercise each storage access pattern here. The compliance runner owns the full language corpus.
	it("matches instant and range results for each access pattern", () => {
		for (const query of [
			'http_requests_total{code="500"}',
			"http_requests_total offset 10m",
			"http_requests_total @ 1700005400",
			"timestamp(http_requests_total)",
			"rate(http_requests_total[5m])",
			"irate(http_requests_total[5m])",
			"increase(http_requests_total[10m] offset 5m)",
			"resets(http_requests_total[30m])",
			"avg_over_time(node_memory_free_bytes[5m])",
			"count_over_time(http_requests_total[5m])",
			"quantile_over_time(0.9, room_temperature_celsius[10m])",
			"histogram_quantile(0.95, sum by (le) (rate(http_request_duration_seconds_bucket[5m])))",
			"absent_over_time(nope_total[5m])",
			"rate(http_requests_total[5m]) / ignoring(code) group_left sum without (code) (rate(http_requests_total[5m]))",
		]) {
			expect
				.soft(mismatch(flatten(run(query, range)), flatten(run(query, range, raw))), query)
				.toBeUndefined()
			expect
				.soft(mismatch(flatten(run(query, instant)), flatten(run(query, instant, raw))), query)
				.toBeUndefined()
		}
	})
})

it("evaluate", () => {
	{
		// rejects a range vector in a range query
		const result = runQuery("x[5m]", { startMs: 0, endMs: 60_000, stepMs: 15_000 }, bucketed)
		expect.soft(Result.isFailure(result)).toBe(true)
	}
	{
		// enforces the point limit
		const result = runQuery(
			"http_requests_total",
			{ startMs: DATA_START_MS, endMs: DATA_END_MS, stepMs: 15_000 },
			bucketed,
			{
				maxSeries: 100,
				maxPoints: 1000,
			},
		)
		expect.soft(Result.isFailure(result) && result.failure.message).toMatch(/too many samples/)
	}
})

describe("regex matchers", () => {
	const at = DATA_START_MS + 3600_000
	const instant = { startMs: at, endMs: at, stepMs: 0 }

	it("match case-insensitively and with POSIX classes, as Prometheus does", () => {
		const count = (q: string) => flatten(run(q, instant)).length
		expect(count('http_requests_total{job=~"(?i)API"}')).toBe(count('http_requests_total{job="api"}'))
		expect(count('http_requests_total{instance=~"[[:alpha:]]:9090"}')).toBe(count("http_requests_total"))
		expect(count("http_requests_total")).toBeGreaterThan(0)
	})
})

describe("explicit instant queries", () => {
	it("read only their start, whatever end the caller passes", () => {
		const requests: Array<SelectorRequest> = []
		const at = DATA_START_MS + 3600_000
		const source = (request: SelectorRequest) => {
			requests.push(request)
			return bucketed(request)
		}
		const wide = run(
			"timestamp(http_requests_total @ end())",
			{ startMs: at, endMs: DATA_END_MS, stepMs: 0, instant: true },
			source,
		)
		const narrow = run("timestamp(http_requests_total @ end())", { startMs: at, endMs: at, stepMs: 0 })
		expect(flatten(wide)).toEqual(flatten(narrow))
		expect(Arr.every(requests, (r) => r.endMs <= at)).toBe(true)
	})
})

describe("resolution limits", () => {
	it("rejects a subquery finer than 11000 points before reading anything", () => {
		let reads = 0
		const counting = (request: SelectorRequest) => {
			reads += 1
			return bucketed(request)
		}
		const result = runQuery(
			"max_over_time(http_requests_total[1y:1ms])",
			{ startMs: DATA_END_MS, endMs: DATA_END_MS, stepMs: 0 },
			counting,
		)
		expect(Result.isFailure(result) && result.failure.message).toMatch(/subquery resolution too fine/)
		expect(reads).toBe(0)
	})
})

describe("top-level resolution", () => {
	const message = (params: QueryParams) => {
		const result = runQuery("vector(1)", params, bucketed)
		return Result.isFailure(result) ? result.failure.message : "ok"
	}

	it("counts intervals like Prometheus: 11000 steps pass, 11001 fail", () => {
		expect.soft(message({ startMs: 0, endMs: 11_000_000, stepMs: 1000 })).toBe("ok")
		expect.soft(message({ startMs: 0, endMs: 11_000_999, stepMs: 1000 })).toBe("ok")
		expect
			.soft(message({ startMs: 0, endMs: 11_001_000, stepMs: 1000 }))
			.toBe(
				"exceeded maximum resolution of 11,000 points per timeseries. Try decreasing the query resolution (?step=XX)",
			)

		// is enforced by evaluate itself, not only runQuery
		const parsed = parse("vector(1)")
		if (Result.isFailure(parsed)) throw new Error(parsed.failure.message)
		const result = evaluate({
			expr: parsed.success,
			params: { startMs: 0, endMs: 1_000_000_000_000, stepMs: 1 },
			data: new Map(),
		})
		expect.soft(Result.isFailure(result) && result.failure.message).toMatch(/exceeded maximum resolution/)
	})
})

describe("review regressions", () => {
	const t0 = 1_700_000_000_000
	const at = (s: number) => t0 + s * 1000
	const source = (
		series: ReadonlyArray<{
			labels: Record<string, string>
			samples: ReadonlyArray<readonly [number, number]>
		}>,
	) => memorySource(series)
	const instant = (s: number) => ({ startMs: at(s), endMs: at(s), stepMs: 0 })
	const ok = (query: string, params: QueryParams, src: ReturnType<typeof memorySource>) => {
		const result = runQuery(query, params, src)
		if (Result.isFailure(result)) throw new Error(`${query}: ${result.failure.message}`)
		return result.success
	}

	it("drops a filtered comparison before checking for duplicate matches", () => {
		{
			const src = source([
				{ labels: { __name__: "a", job: "x", i: "1" }, samples: [[at(10), 0]] },
				{ labels: { __name__: "a", job: "x", i: "2" }, samples: [[at(10), 2]] },
				{ labels: { __name__: "b", job: "x" }, samples: [[at(10), 1]] },
			])
			expect.soft(flatten(ok("a > on(job) b", instant(20), src))).toHaveLength(1)
		}
		{
			// gives a negated series the evaluation time and rejects duplicate label sets
			const src = source([
				{ labels: { __name__: "a", job: "x" }, samples: [[at(15), 1]] },
				{ labels: { __name__: "b", job: "x" }, samples: [[at(15), 1]] },
			])
			expect.soft(flatten(ok("timestamp(-a)", instant(20), src))[0]?.[2]).toBe(at(20) / 1000)
			const dup = runQuery('-{__name__=~"a|b"}', instant(20), src)
			expect.soft(Result.isFailure(dup) && dup.failure.message).toMatch(/same labelset/)
		}
		{
			// charges raw range samples against the point budget
			const samples = [15, 30, 45, 60].map((s): readonly [number, number] => [at(s), s])
			const result = runQuery("x[1m]", instant(60), source([{ labels: { __name__: "x" }, samples }]), {
				maxSeries: 10,
				maxPoints: 2,
			})
			expect.soft(Result.isFailure(result) && result.failure.message).toMatch(/too many samples/)
		}
	})
})

describe("second-review regressions", () => {
	const t0 = 1_700_000_000_000
	const at = (s: number) => t0 + s * 1000
	const instant = (s: number) => ({ startMs: at(s), endMs: at(s), stepMs: 0 })
	const one = (labels: Record<string, string>, samples: ReadonlyArray<readonly [number, number]>) =>
		memorySource([{ labels: { __name__: "x", ...labels }, samples }])
	const value = (query: string, params: QueryParams, src: ReturnType<typeof memorySource>) => {
		const result = runQuery(query, params, src)
		if (Result.isFailure(result)) throw new Error(result.failure.message)
		return flatten(result.success)[0]?.[2]
	}

	it("charges a range function's raw input against the budget", () => {
		{
			const src = one(
				{},
				[15, 30, 45, 60].map((s): readonly [number, number] => [at(s), s]),
			)
			const result = runQuery("quantile_over_time(0.5, x[1m])", instant(60), src, {
				maxSeries: 10,
				maxPoints: 2,
			})
			expect.soft(Result.isFailure(result) && result.failure.message).toMatch(/too many samples/)
		}
		{
			// reads an infinite value at a whole rank in quantile_over_time, as the aggregation does
			const src = one({}, [
				[at(10), 1],
				[at(20), Infinity],
			])
			expect.soft(value("quantile_over_time(0, x[1m])", instant(30), src)).toBe(1)
		}
		{
			// refuses an invalid smoothing factor instead of returning nothing
			const src = one({}, [
				[at(10), 1],
				[at(20), 2],
			])
			const result = runQuery("double_exponential_smoothing(x[1m], 0, 0.5)", instant(30), src)
			expect.soft(Result.isFailure(result) && result.failure.message).toMatch(/smoothing factor/)
		}
	})
})

describe("prototype-named labels and the native-histogram functions", () => {
	const at = DATA_START_MS + 3600_000
	const instant = { startMs: at, endMs: at, stepMs: 0 }

	it("reads a label named like an Object member as missing", () => {
		const joined = flatten(
			run('label_join(http_requests_total, "joined", "-", "constructor", "code")', instant),
		)
		expect.soft(joined.length).toBeGreaterThan(0)
		expect.soft(Arr.some(joined, ([key]) => Str.includes("function")(key))).toBe(false)
		expect
			.soft(flatten(run('sort_by_label(http_requests_total, "toString")', instant)).length)
			.toBeGreaterThan(0)

		// answers histogram_fraction from classic buckets and nothing for float-only functions
		const fraction = flatten(
			run("histogram_fraction(-Inf, +Inf, http_request_duration_seconds_bucket)", instant),
		)
		expect.soft(fraction.length).toBeGreaterThan(0)
		for (const [, , v] of fraction) expect.soft(v).toBe(1)
		expect
			.soft(flatten(run("histogram_count(http_request_duration_seconds_bucket)", instant)))
			.toEqual([])
	})
})

describe("go-live engine fixes", () => {
	const t0 = 1_700_000_040_000
	const instant = (ms: number) => ({ startMs: ms, endMs: ms, stepMs: 0 })
	const value = (query: string, params = instant(180_000), src = memorySource([])) =>
		flatten(run(query, params, src))[0]?.[2]
	// Values at the subquery steps 60s, 120s and 180s.
	const steps = (a: string, b: string, c: string) =>
		`(vector(${a}) * (time() == bool 60) + vector(${b}) * (time() == bool 120) + vector(${c}) * (time() == bool 180))[3m:1m]`

	it("sums with Kahan compensation and averages without overflow, as Prometheus 3.5", () => {
		expect.soft(value(`sum_over_time(${steps("1", "-1e16", "1e16")})`)).toBe(1)
		expect.soft(value(`avg_over_time(${steps("1", "-1e16", "1e16")})`)).toBe(1 / 3)
		expect.soft(value("avg_over_time(vector(1e308)[3m:1m])")).toBe(1e308)
		expect.soft(value("sum_over_time(vector(1e308)[3m:1m])")).toBe(Number.POSITIVE_INFINITY)
		expect.soft(value(`avg_over_time(${steps("-1e308", "1e308", "1e308")})`)).toBe(3.333333333333333e307)
		expect.soft(value(`avg_over_time(${steps("1e308", "1e308", "-1e308")})`)).toBe(3.333333333333333e307)

		// compensates bucket sums so bucket and raw mode agree
		const src = memorySource([
			{
				labels: { __name__: "g" },
				samples: [
					[t0 + 10_000, 1],
					[t0 + 20_000, -1e16],
					[t0 + 30_000, 1e16],
				],
			},
		])
		const rawSrc = (request: SelectorRequest) => src({ ...request, widthMs: 0, needsValues: true })
		for (const source of [src, rawSrc]) {
			expect.soft(value("sum_over_time(g[1m])", instant(t0 + 40_000), source)).toBe(1)
			expect.soft(value("avg_over_time(g[1m])", instant(t0 + 40_000), source)).toBe(1 / 3)
		}
	})
})

describe("pushed subtrees", () => {
	const pushedRate = (series: number, steps: number, maxPoints: number) => {
		const parsed = parse("rate(x[1m])")
		if (Result.isFailure(parsed)) throw new Error(parsed.failure.message)
		const stepIndexes = Arr.makeBy(steps, (j) => j)
		return evaluate({
			expr: parsed.success,
			params: { startMs: 0, endMs: (steps - 1) * 60_000, stepMs: 60_000 },
			data: new Map(),
			pushed: new Map([
				[
					parsed.success,
					{
						series: Arr.makeBy(series, (i) => ({
							labels: { __name__: "x", id: `${i}` },
							steps: stepIndexes,
							values: stepIndexes,
						})),
					},
				],
			]),
			limits: { maxSeries: 100, maxPoints },
		})
	}

	it("refuses a pushed answer with more samples than the point budget", () => {
		const result = pushedRate(4, 10, 39)
		expect(Result.isFailure(result) && result.failure.message).toMatch(/too many samples/)
	})
})

describe("fourth-review engine regressions", () => {
	const t0 = 1_700_000_040_000

	const first = (query: string, params: QueryParams, src: (r: SelectorRequest) => SelectorData) =>
		flatten(run(query, params, src))[0]?.[2]

	it("fits a regression on one-sample buckets relative to the intercept, not the window start", () => {
		const week = 604_800_000
		const src = memorySource([
			{
				labels: { __name__: "d" },
				samples: [
					[t0 + week - 2, 0],
					[t0 + week - 1, 1],
				],
			},
		])
		const raw = (request: SelectorRequest) => src({ ...request, widthMs: 0, needsValues: true })
		const params = { startMs: t0 + week, endMs: t0 + week, stepMs: 0 }
		expect(first("deriv(d[1w])", params, raw)).toBeCloseTo(1000, 6)
	})
})
