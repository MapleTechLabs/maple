import { describe, expect, it } from "vitest"
import { Schema } from "effect"
import { ProbeComparison } from "@maple/domain/http/probes"
import { compareCaptures } from "./probe-comparison"

const captures = [
	{ trace_id: "a", span_id: "a1", argument_group: "1" },
	{ trace_id: "b", span_id: "b1", argument_group: "1" },
	{ trace_id: "c", span_id: "c1", argument_group: "2" },
]
const reference = {
	trace_id: "a",
	root_span_id: "a0",
	operation: "POST /checkout",
	root_status: "Unset",
	root_duration_ms: 10,
}
const failed = { ...reference, trace_id: "b", root_span_id: "b0", root_status: "Error" }
const slow = { ...reference, trace_id: "c", root_span_id: "c0", root_status: "Ok", root_duration_ms: 40 }
const error = { kind: "error" } as const
const latency = { kind: "latency", threshold_ms: 40 } as const

describe("matching requests with a probe", () => {
	it("selects the first outcome match even when a later argument is different", () => {
		const pair = compareCaptures(error, captures, [reference, failed, { ...slow, root_status: "Error" }])
		expect(pair).toEqual({
			argument_equal: true,
			reference: {
				trace_id: "a",
				span_id: "a1",
				root_span_id: "a0",
				root_status: "Unset",
				root_duration_ms: 10,
			},
			affected: {
				trace_id: "b",
				span_id: "b1",
				root_span_id: "b0",
				root_status: "Error",
				root_duration_ms: 10,
			},
		})
	})
	it("includes the latency boundary and excludes failures from latency comparisons", () => {
		expect(compareCaptures(latency, captures, [failed, slow])).toBeUndefined()
		expect(compareCaptures(latency, captures, [reference, failed, slow])).toMatchObject({
			argument_equal: false,
			reference: { trace_id: "a" },
			affected: { trace_id: "c" },
		})
	})
	it("needs two unambiguous roots for the same operation", () => {
		for (const roots of [
			[reference],
			[reference, slow],
			[reference, { ...failed, operation: "POST /refund" }],
			[reference, { ...failed, trace_id: "a" }],
			[reference, failed, { ...failed, root_span_id: "other" }],
			[{ ...reference, root_status: "Unknown" }, failed],
		])
			expect(compareCaptures(error, captures, roots)).toBeUndefined()
	})
	it("requires an explicit bounded integer latency threshold", () => {
		for (const threshold_ms of [undefined, -1, 0, 0.1, 900001, "45"])
			expect(Schema.is(ProbeComparison)({ kind: "latency", threshold_ms })).toBe(false)
	})
})
