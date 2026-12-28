import { describe, expect, it } from "vitest"
import { importedPeriodOf, sharedDataOf } from "./shared-data"

const HOUR = 3_600_000
const LIVE_AT = Date.parse("2026-12-12T11:30:00Z")
const row = (
	tool: string,
	signal: "logs" | "traces" | "metrics",
	from_day: string | null,
	uploaded_days = 7,
) => ({
	tool,
	signal,
	from_day,
	to_day: "2026-12-11",
	days: 7,
	uploaded_days,
})
const history = [
	row("grafana", "logs", "2026-12-01"),
	row("grafana", "traces", "2026-12-05"),
	row("sentry", "traces", "2026-11-20"),
	row("sentry", "metrics", "2026-12-01", 6),
]
const withHistory = { readyAt: Date.parse("2026-12-12T13:00:00Z"), hasHistory: true }
const withoutHistory = { fromMs: LIVE_AT, readyAt: LIVE_AT + 24 * HOUR, hasHistory: false }

it("knows the days on which all imported data of an item is there", () => {
	expect(importedPeriodOf(history, "grafana", ["logs", "traces", "metrics"])).toEqual({
		fromMs: Date.parse("2026-12-05T00:00:00Z"),
		toMs: Date.parse("2026-12-12T00:00:00Z"),
	})
	expect(importedPeriodOf(history, "grafana", ["metrics"])).toBeNull()
})

describe("sharedDataOf", () => {
	it("begins where the history of everything the item uses begins", () => {
		const shared = sharedDataOf({ liveAt: LIVE_AT, history }, "grafana", ["logs", "traces"])
		expect(shared).toEqual({ ...withHistory, fromMs: Date.parse("2026-12-05T00:00:00Z") })
	})

	it("prefers the history of the item's own tool, and takes another tool's without one", () => {
		const from = (tool: string) => sharedDataOf({ liveAt: LIVE_AT, history }, tool, ["traces"]).fromMs
		expect(from("sentry")).toBe(Date.parse("2026-11-20T00:00:00Z"))
		expect(from("checkly")).toBe(Date.parse("2026-12-05T00:00:00Z"))
	})

	it("waits for a day of live data when some of it was not imported completely", () => {
		expect(sharedDataOf({ liveAt: LIVE_AT, history }, "sentry", ["traces", "metrics"])).toEqual(
			withoutHistory,
		)
		expect(sharedDataOf({ liveAt: LIVE_AT, history: [] }, "sentry", ["traces"])).toEqual(withoutHistory)
	})
})
