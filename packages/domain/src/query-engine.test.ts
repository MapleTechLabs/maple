import { expect, it } from "vitest"
import { Schema } from "effect"
import { QuerySpec, describeQuerySpecDecodeError } from "./query-engine"

const unionMessage = (raw: unknown): string => {
	const result = Schema.decodeUnknownResult(QuerySpec)(raw)
	return result._tag === "Failure" ? result.failure.message : ""
}

it("describeQuerySpecDecodeError", () => {
	{
		// reports only the arm the caller targeted, on one line
		const raw = {
			kind: "breakdown",
			source: "metrics",
			metric: "median",
			groupBy: "service",
			filters: { metricName: "a", metricType: "sum" },
		}
		const message = describeQuerySpecDecodeError(raw, unionMessage(raw))
		expect
			.soft(message)
			.toBe(
				'Invalid query for source=metrics kind=breakdown: Expected "avg" | "sum" | "min" | "max" | "count" | "latest" | "rate" | "increase" | "p50" | "p75" | "p90" | "p95" | "p99" at ["metric"]',
			)
	}
	{
		// falls back to a single line for an unknown source/kind
		const raw = { kind: "nope", source: "metrics" }
		expect.soft(describeQuerySpecDecodeError(raw, unionMessage(raw))).not.toContain("\n")
	}
})
