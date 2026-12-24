import { expect, it } from "vitest"
import { scopeSummary } from "./tool-analytics"

const totals = { calls: 10_000, sessions: 8, errors: 0, p50: 0, p90: 0, p95: 0 }

it("scopeSummary never matches more calls than it counts", () => {
	expect(scopeSummary({ ...totals, calls: 120 }, 4_000)).toBe("120 of 4K calls match · 8 sessions")
	// The table's 50 busiest tools hold fewer calls than the window.
	expect(scopeSummary(totals, 9_500)).toBe("10K calls · 8 sessions")
})
