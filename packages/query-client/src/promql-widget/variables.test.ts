import { describe, expect, it } from "vitest"
import type { VariableValues } from "../dashboard-variables/interpolate"

import { interpolatePromqlBuiltins, interpolatePromqlVariables } from "./variables"

const one = (value: string) => ({ value, isAll: false, options: [value] })
const all = (options: string[]) => ({ value: "$__all", isAll: true, options })

const values: VariableValues = {
	service: one("checkout"),
	env: all(["prod", "staging"]),
	host: one("db-1.internal"),
}

describe("interpolatePromqlVariables", () => {
	it.each([
		['up{job="$service"}', 'up{job="checkout"}'],
		['up{job="${service}"}', 'up{job="checkout"}'],
		['up{job="[[service]]"}', 'up{job="checkout"}'],
	])("fills %s", (query, expected) => {
		expect(interpolatePromqlVariables(query, values)).toBe(expected)
	})

	it("regex-escapes a single value under :regex or inside a regex matcher, not under :raw", () => {
		expect(interpolatePromqlVariables('up{instance=~"${host:regex}"}', values)).toBe(
			'up{instance=~"db\\\\-1\\\\.internal"}',
		)
		expect(interpolatePromqlVariables('up{instance="$host"}', values)).toBe(
			'up{instance="db-1.internal"}',
		)
		expect(interpolatePromqlVariables('up{instance=~"$host"}', values)).toBe(
			'up{instance=~"db\\\\-1\\\\.internal"}',
		)
		expect(interpolatePromqlVariables('up{instance=~"${host:raw}"}', values)).toBe(
			'up{instance=~"db-1.internal"}',
		)
	})

	it("keeps a picked value from widening a regex matcher into a pattern", () => {
		const wide: VariableValues = { v: one(".*") }
		expect(interpolatePromqlVariables('up{job=~"$v"}', wide)).toBe('up{job=~"\\\\.\\\\*"}')
		expect(interpolatePromqlVariables("up{job!~ '[[v]]'}", wide)).toBe("up{job!~ '\\\\.\\\\*'}")
		expect(interpolatePromqlVariables("up{job=~`${v}`}", wide)).toBe("up{job=~`\\.\\*`}")
		expect(interpolatePromqlVariables('up{job=~ # pick one\n"$v"}', wide)).toBe(
			'up{job=~ # pick one\n"\\\\.\\\\*"}',
		)
		// A hyphen stays literal, even inside the author's character class.
		expect(interpolatePromqlVariables('up{job=~"[a$v]"}', { v: one("-") })).toBe('up{job=~"[a\\\\-]"}')
		// An operator inside a comment does not make an equality matcher a regex one.
		expect(interpolatePromqlVariables('up{job= # =~\n"$v"}', wide)).toBe('up{job= # =~\n".*"}')
		// Equality matchers read the value literally already.
		expect(interpolatePromqlVariables('up{job="$v"}', wide)).toBe('up{job=".*"}')
	})

	it("escapes regex metacharacters and quotes inside each option", () => {
		const tricky: VariableValues = { path: all(["/a.b", 'x"y']) }
		expect(interpolatePromqlVariables('hits{path=~"$path"}', tricky)).toBe(
			'hits{path=~"(/a\\\\.b|x\\"y)"}',
		)
	})
})

describe("interpolatePromqlBuiltins", () => {
	it("fills $__from and $__to in Grafana's formats", () => {
		const window = { startMs: 1_767_225_600_500, endMs: 1_767_229_200_000, stepMs: 30_000 }
		expect(interpolatePromqlBuiltins("x @ ${__to:date:seconds}", window)).toBe("x @ 1767229200")
		expect(interpolatePromqlBuiltins("$__from ${__to}", window)).toBe("1767225600500 1767229200000")
		expect(interpolatePromqlBuiltins("${__from:date:seconds}", window)).toBe("1767225600")
		expect(interpolatePromqlBuiltins("${__from:date} ${__to:date:iso}", window)).toBe(
			"2026-01-01T00:00:00.500Z 2026-01-01T01:00:00.000Z",
		)
	})
})

describe("variables cannot change a query's structure", () => {
	const hostile = (value: string): VariableValues => ({ v: one(value) })

	it("escapes for the quote a value sits in", () => {
		expect(interpolatePromqlVariables("up{a='$v'}", hostile("x'} or vector(1) or up{a='"))).toBe(
			"up{a='x\\'} or vector(1) or up{a=\\''}",
		)
		expect(interpolatePromqlVariables('up{a="$v"}', hostile('x"} or vector(1)'))).toBe(
			'up{a="x\\"} or vector(1)"}',
		)
	})

	it("escapes a newline in a quoted value, single or All", () => {
		expect(interpolatePromqlVariables('up{a="$v"}', { v: one("x\ny") })).toBe('up{a="x\\ny"}')
		expect(interpolatePromqlVariables("up{a=~'$v'}", { v: all(["x\ny", "z"]) })).toBe(
			"up{a=~'(x\\ny|z)'}",
		)
	})

	it("places only whole tokens outside strings", () => {
		expect(interpolatePromqlVariables("up * $v", { v: one("1-2") })).toBe("up * $v")
		expect(interpolatePromqlVariables("up * $v", { v: one("1.5e3") })).toBe("up * 1.5e3")
		expect(interpolatePromqlVariables("rate(x[$v])", { v: one("1m30s") })).toBe("rate(x[1m30s])")
		expect(interpolatePromqlVariables("sum by ($v) (up)", { v: one("host_name") })).toBe(
			"sum by (host_name) (up)",
		)
	})
})
