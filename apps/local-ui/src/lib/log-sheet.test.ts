import { describe, expect, it } from "vitest"
import { traceHash } from "./log-sheet"

describe("traceHash", () => {
	it("selects the log's span, and none for a log that names none", () => {
		expect(traceHash("t1", "s1")).toBe("#/traces/t1?spanId=s1")
		expect(traceHash("t1", undefined)).toBe("#/traces/t1")
		expect(traceHash("t1", "")).toBe(traceHash("t1", undefined))
	})
})
