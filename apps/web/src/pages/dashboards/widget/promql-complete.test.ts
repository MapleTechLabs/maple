import { Array as Arr, String as Str } from "effect"
import { describe, expect, it } from "vitest"
import { completionContextAt, onlyMetricOf, promqlParseError } from "./promql-complete"
import { EMPTY_DISCOVERY, discoveryKey, discoveryRequestsFor, suggestionsFor } from "./promql-suggest"

/** The context with the caret where `|` sits. */
const at = (marked: string) => {
	const [before, after = ""] = Str.split(marked, "|")
	return completionContextAt(before + after, before.length)
}

it("completionContextAt", () => {
	// completes label names inside braces, scoped to the metric before them
	expect.soft(at("http_requests_total{|")).toEqual({
		kind: "labelName",
		from: 20,
		prefix: "",
		metric: "http_requests_total",
	})
	expect
		.soft(at('up{job="api", ins|'))
		.toEqual({ kind: "labelName", from: 14, prefix: "ins", metric: "up" })
	expect.soft(at("{ser|")).toEqual({ kind: "labelName", from: 1, prefix: "ser", metric: null })

	// completes label values for the label and metric of the matcher
	expect.soft(at('up{job="ap|')).toEqual({
		kind: "labelValue",
		from: 8,
		prefix: "ap",
		metric: "up",
		label: "job",
		quote: '"',
	})
	expect.soft(at("up{job=~|")).toMatchObject({ kind: "labelValue", label: "job", quote: null })
	expect.soft(at('{"service.name"="ap|')).toMatchObject({
		kind: "labelValue",
		label: "service.name",
		metric: null,
	})
	expect.soft(at('{"http\\u002eserver", |')).toMatchObject({ kind: "labelName", metric: "http.server" })
	expect.soft(at('{"http.server.duration", |')).toMatchObject({
		kind: "labelName",
		metric: "http.server.duration",
	})
	expect.soft(at('up{job="api"|')).toBeNull()
})

describe("onlyMetricOf", () => {
	it("names none when the query selects several metrics or none", () => {
		expect(onlyMetricOf("up or sum by (job) (http_requests_total)")).toBeNull()
		expect(onlyMetricOf('{job="a"}')).toBeNull()
	})
})

it("promqlParseError", () => {
	// accepts valid queries, with variables standing in as valid tokens
	expect.soft(promqlParseError("sum by (job) (rate(http_requests_total[$__rate_interval]))")).toBeNull()
	expect.soft(promqlParseError('up{job="$job"} offset $shift')).toBeNull()
	expect.soft(promqlParseError("")).toBeNull()

	// points at the token the parser stopped on
	const error = promqlParseError("sum(rate(up[5m])) +* 2")
	expect.soft(error?.message).toContain("syntax error")
	expect.soft(error).toMatchObject({ from: 19 })
})

it("suggestionsFor", () => {
	// quotes a picked label value, or escapes it for the quotes the caret is inside
	const base = { kind: "labelValue", from: 0, prefix: "", metric: "up", label: "job" } as const
	const [request] = discoveryRequestsFor({ ...base, quote: null }, EMPTY_DISCOVERY)
	expect.soft(request).toEqual({ label: "job", match: '{__name__="up"}' })
	const discovery = { entries: { [discoveryKey(request ?? {})]: ['a"b\\c'] }, requested: [] }
	const insertFor = (quote: string | null) => suggestionsFor({ ...base, quote }, discovery, [])[0]?.insert
	expect.soft(insertFor(null)).toBe('"a\\"b\\\\c"')
	expect.soft(insertFor('"')).toBe('a\\"b\\\\c')
	expect.soft(insertFor("'")).toBe('a"b\\\\c')

	// writes UTF-8 metric and label names quoted
	const metrics = {
		entries: { [discoveryKey({ label: "__name__" })]: ["http.server.duration"] },
		requested: [],
	}
	const metric = suggestionsFor({ kind: "expression", from: 0, prefix: "http" }, metrics, [])[0]
	expect.soft(metric?.insert).toBe('{"http.server.duration"}')
	const labels = { entries: { [discoveryKey({})]: ["service.name", "job"] }, requested: [] }
	const inserts = Arr.map(
		suggestionsFor({ kind: "labelName", from: 0, prefix: "", metric: null }, labels, []),
		(s) => s.insert,
	)
	expect.soft(inserts).toEqual(['"service.name"', "job"])
})
