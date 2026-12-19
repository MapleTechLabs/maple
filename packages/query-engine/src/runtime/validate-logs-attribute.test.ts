import { assert, describe, it } from "@effect/vitest"
import { Schema } from "effect"
import { LogsBreakdownQuery } from "@maple/domain/query-engine"

const decodeBreakdown = Schema.decodeUnknownSync(LogsBreakdownQuery)

describe("logs attribute grouping", () => {
	it("rejects an unknown logs groupBy at decode", () => {
		assert.throws(() =>
			decodeBreakdown({ kind: "breakdown", source: "logs", metric: "count", groupBy: "span_name" }),
		)
	})
})
