import { Result } from "effect"
import { describe, expect, it } from "vitest"
import type { Expr } from "./ast"
import { formatDuration, parseDurationMs } from "./literals"
import { parse } from "./parser"
import { print } from "./print"

const ok = (query: string): Expr => {
	const result = parse(query)
	if (Result.isFailure(result)) throw new Error(`${query}: ${result.failure.message}`)
	return result.success
}

const errorOf = (query: string): string => {
	const result = parse(query)
	return Result.isFailure(result) ? result.failure.message : "parsed"
}

describe("parse", () => {
	it("escapes quoted label names in grouping, matching and label function arguments", () => {
		expect(ok('sum by ("http.route", __name__) (x)')).toMatchObject({
			grouping: ["http_route", "__name__"],
		})
		expect(ok('a * on ("k.8s") group_left ("x.y") b')).toMatchObject({
			matching: { labels: ["k_8s"], include: ["x_y"] },
		})
		expect(ok('label_replace(x, "dst.a", "$1", "src.b", "(.*)")')).toMatchObject({
			args: [{}, { value: "dst_a" }, { value: "$1" }, { value: "src_b" }, { value: "(.*)" }],
		})
		expect(ok('label_join(x, "d.a", "-", "s.1", "s.2")')).toMatchObject({
			args: [{}, { value: "d_a" }, { value: "-" }, { value: "s_1" }, { value: "s_2" }],
		})
		expect(ok('count_values("v.x", x)')).toMatchObject({ param: { value: "v_x" } })
		expect(ok('count_values(("v.x"), x)')).toMatchObject({ param: { expr: { value: "v_x" } } })
		expect(ok('label_replace(x, ("dst.a"), "$1", (("src.b")), "(.*)")')).toMatchObject({
			args: [{}, { expr: { value: "dst_a" } }, {}, { expr: { expr: { value: "src_b" } } }, {}],
		})
		expect(ok('x{foo__bar="1"}')).toMatchObject({ matchers: [{}, { name: "foo__bar" }] })
	})

	it("round-trips through print", () => {
		const queries = [
			'histogram_quantile(0.95, sum by (le, service) (rate(http_server_duration_bucket{env="prod"}[5m])))',
			"sum without (instance) (rate(x[5m])) / on(job) group_left(team) team_info",
			'{"a.b", c="d"}[1m] offset 1h',
			'{__name__="a", __name__="b"}',
			'{__name__="a.b", __name__="a.b"}',
			'{__name__="a.b", __name__=~"a.*"}',
			"-x + 2",
			"x @ start()",
			"avg_over_time(up[10m:1m])",
		]
		for (const query of queries) {
			const once = ok(query)
			expect(ok(print(once))).toEqual(once)
		}
	})
})

describe("parse errors", () => {
	it("rejects syntax errors with a position", () => {
		const result = parse("sum(rate(x[5m])")
		expect(Result.isFailure(result) && result.failure.message).toMatch(/syntax error|unexpected end/)
	})

	it("rejects type errors the way Prometheus does", () => {
		expect(errorOf("rate(x)")).toMatch(/expected type matrix/)
		expect(errorOf("sum(x[5m])")).toMatch(/expected type vector/)
		expect(errorOf("1 > 2")).toMatch(/BOOL modifier/)
		expect(errorOf("1 and x")).toMatch(/set operator/)
		expect(errorOf("a + bool b")).toMatch(/comparison operators/)
		expect(errorOf("a and on(x) group_left b")).toMatch(/no grouping allowed/)
		expect(errorOf("topk(x)")).toMatch(/wrong number of arguments/)
		expect(errorOf("clamp(x, 1)")).toMatch(/argument/)
		expect(errorOf("label_join(up)")).toBe(
			'expected at least 3 argument(s) in call to "label_join", got 1',
		)
	})

	it("points a type error at the expression it is about", () => {
		const positionOf = (query: string) => {
			const result = parse(query)
			return Result.isFailure(result) ? result.failure.position : -1
		}
		expect(positionOf('topk("v", up)')).toBe(5)
		expect(positionOf("sum(x[5m])")).toBe(4)
		expect(positionOf("up + rate(x)")).toBe(10)
	})

	it("converts numeric durations and @ times the way Prometheus does", () => {
		const selectorOf = (query: string) => {
			const result = parse(query)
			if (Result.isFailure(result)) throw new Error(result.failure.message)
			const expr = result.success
			return expr.type === "MatrixSelector"
				? expr.vector
				: expr.type === "VectorSelector"
					? expr
					: undefined
		}
		// Nanoseconds, then truncated to milliseconds: 1.0006s is a 1000ms range.
		const range = parse("x[1.0006]")
		expect(
			Result.isSuccess(range) && range.success.type === "MatrixSelector" && range.success.rangeMs,
		).toBe(1000)
		expect(selectorOf("x offset 1.0006")?.offsetMs).toBe(1000)
		// @ rounds to whole milliseconds, halves away from zero.
		expect(selectorOf("x @ -0.0004")?.at).toEqual({ kind: "time", timeMs: 0 })
		expect(selectorOf("x @ -0.0005")?.at).toEqual({ kind: "time", timeMs: -1 })
		expect(selectorOf("x @ 0.0005")?.at).toEqual({ kind: "time", timeMs: 1 })
	})

	// Pinned from Prometheus model.Duration.String: years and weeks only when they divide exactly.
	it.each([
		["90d", 90 * 86_400_000],
		["1y", 365 * 86_400_000],
		["2y", 730 * 86_400_000],
		["2w", 14 * 86_400_000],
		["52w", 364 * 86_400_000],
		["8d", 8 * 86_400_000],
		["7d1h", 7 * 86_400_000 + 3_600_000],
		["400d", 400 * 86_400_000],
		["372d", 372 * 86_400_000],
		["1h30m", 5_400_000],
		["1d1h", 90_000_000],
		["0s", 0],
		["1ms", 1],
		["1s500ms", 1500],
		["1m1s1ms", 61_001],
		["-90d", -90 * 86_400_000],
	])("formats %s as Prometheus does and reads it back", (text, ms) => {
		expect(formatDuration(ms)).toBe(text)
		if (ms >= 0) expect(parseDurationMs(text)).toBe(ms)
	})
})

describe("print keeps meaning", () => {
	it("fails cleanly on an escape past U+10FFFF", () => {
		expect(errorOf('x{a="\\U00110000"}')).toMatch(/invalid string literal/)
	})
})

describe("second-review parser regressions", () => {
	it("decodes byte escapes as UTF-8", () => {
		expect(ok('x{city="\\xc3\\xa9"}')).toMatchObject({ matchers: [{}, { value: "é" }] })
	})

	it("keeps a leading byte-order mark from byte escapes", () => {
		expect(ok('x{v="\\xef\\xbb\\xbfabc"}')).toMatchObject({ matchers: [{}, { value: "\uFEFFabc" }] })
	})
})

describe("go-live parser fixes", () => {
	const num = (value: number): Expr => ({ type: "NumberLiteral", value })

	it("reads signed number literals where the grammar folds the sign into the token", () => {
		expect(ok("-1")).toEqual(num(-1))
		expect(ok("+1")).toEqual(num(1))
		expect(ok("-0x10")).toEqual(num(-16))
		expect(ok("-Inf")).toEqual(num(Number.NEGATIVE_INFINITY))
		expect(ok("--1")).toEqual(num(1))
		expect(ok("x > -5")).toMatchObject({ op: ">", rhs: num(-5) })
		expect(ok("x * -1")).toMatchObject({ op: "*", rhs: num(-1) })
		expect(ok("x * - 1")).toMatchObject({ op: "*", rhs: num(-1) })
		expect(ok("x + -1")).toMatchObject({ op: "+", rhs: num(-1) })
		expect(ok("2 ^ -1")).toMatchObject({ op: "^", lhs: num(2), rhs: num(-1) })
	})

	it("prints negative literals and modifiers on the right operand so they parse back", () => {
		for (const query of [
			"x > -5",
			"x * -1",
			"1 - -1",
			"2 ^ -1",
			"-2 ^ 2",
			"2 * -3 ^ 2",
			"-0",
			"a / b offset 1d",
			"sum(a) / b @ 100",
			"-up offset 1m",
		]) {
			expect(ok(print(ok(query))), query).toEqual(ok(query))
		}
		expect(print(ok("-2 ^ 2"))).toBe("-2 ^ 2")
		expect(print(ok("x * -1"))).toBe("x * -1")
	})
})

describe("fourth-review parser regressions", () => {
	it("rejects a number literal that overflows float64", () => {
		expect(errorOf("1e309")).toMatch(/error parsing number/)
		expect(errorOf("-1e309")).toMatch(/error parsing number/)
		expect(ok("Inf")).toEqual({ type: "NumberLiteral", value: Number.POSITIVE_INFINITY })
	})
})
