import { Schema } from "effect"
import { describe, expect, it } from "vitest"
import { SearchConsoleDay } from "./query-engine"

const isDay = Schema.is(SearchConsoleDay)

describe("SearchConsoleDay", () => {
	it("rejects days the calendar does not have", () => {
		expect(isDay("2026-02-31")).toBe(false)
		expect(isDay("2026-13-01")).toBe(false)
		expect(isDay("2026-00-10")).toBe(false)
		expect(isDay("2025-02-29")).toBe(false)
	})
})
