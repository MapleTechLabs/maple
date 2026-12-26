import { describe, expect, it } from "vitest"
import { daySendableAt, daysOfRange, historyEndsOf, historyRangeOf } from "./history-range"
import { keptHistoryDays } from "./model"

const at = (iso: string) => Date.parse(iso)
const thirty = { selected: 30, available: null, kept: 365 }

describe("historyRangeOf", () => {
	it("ends with the last full day while nothing is live", () => {
		expect(
			historyRangeOf(
				[{ service: "web", liveSince: null }],
				{ selected: 7, available: null, kept: 365 },
				at("2026-12-10T09:00:00Z"),
			),
		).toEqual({ fromDay: "2026-12-03", toDay: "2026-12-09", settled: false })
	})

	it("ends with the day the last service went live", () => {
		expect(
			historyRangeOf(
				[
					{ service: "web", liveSince: at("2026-12-10T23:00:00Z") },
					{ service: "api", liveSince: at("2026-12-11T00:30:00Z") },
				],
				thirty,
				at("2026-12-14T00:00:00Z"),
			),
		).toEqual({ fromDay: "2026-11-10", toDay: "2026-12-11", settled: true })
	})

	it("waits two hours for a service that sends nothing", () => {
		const services = [
			{ service: "web", liveSince: at("2026-12-10T10:00:00Z") },
			{ service: "api", liveSince: null },
		]
		expect(historyRangeOf(services, thirty, at("2026-12-10T11:00:00Z"))).toMatchObject({
			toDay: "2026-12-09",
			settled: false,
		})
		expect(historyRangeOf(services, thirty, at("2026-12-10T12:30:00Z"))).toMatchObject({
			toDay: "2026-12-10",
			settled: true,
		})
	})

	it("takes no more days than the tool has", () => {
		expect(
			historyRangeOf([], { selected: 90, available: 14, kept: 365 }, at("2026-12-15T12:00:00Z")),
		).toMatchObject({
			fromDay: "2026-12-01",
		})
		expect(historyRangeOf([], { selected: 0, available: 14, kept: 365 }, 0)).toBeNull()
		expect(historyRangeOf([], { selected: 30, available: 0, kept: 365 }, 0)).toBeNull()
	})

	it("takes no more days than Maple keeps", () => {
		const retention = { logs: 7, traces: 30, metrics: 90, events: 90 }
		const from = (signal: "logs" | "events") =>
			historyRangeOf(
				[],
				{ selected: 90, available: null, kept: keptHistoryDays(signal, retention) },
				at("2026-12-15T12:00:00Z"),
			)?.fromDay
		expect(from("logs")).toBe("2026-12-08")
		// The gateway takes events of the last 30 days, whatever the organization keeps.
		expect(from("events")).toBe("2026-11-17")
	})
})

describe("the days of a move without live data", () => {
	const APPROVED = at("2026-12-12T14:20:00Z")
	const rangeAt = (importApprovedAt: number | null, now: number) =>
		historyRangeOf(
			historyEndsOf({ scope: "history", importApprovedAt }, []),
			{ selected: 7, available: null, kept: 365 },
			now,
		)

	it("are the same before and after the person starts the import", () => {
		const week = { fromDay: "2026-12-05", toDay: "2026-12-11" }
		expect(rangeAt(null, APPROVED)).toEqual({ ...week, settled: false })
		expect(rangeAt(APPROVED, APPROVED)).toEqual({ ...week, settled: true })
		// A day later the import still takes what was approved.
		expect(rangeAt(APPROVED, APPROVED + 86_400_000)).toEqual({ ...week, settled: true })
	})
})

describe("historyRangeOf long after the switch", () => {
	const services = [{ service: "web", liveSince: at("2026-12-10T10:00:00Z") }]
	const week = { selected: 30, available: null, kept: 7 }

	it("leaves out the days that have expired since", () => {
		expect(historyRangeOf(services, week, at("2026-12-14T12:00:00Z"))).toMatchObject({
			fromDay: "2026-12-07",
			toDay: "2026-12-10",
		})
	})

	it("is over once everything before the switch has expired", () => {
		expect(historyRangeOf(services, week, at("2026-12-18T12:00:00Z"))).toBeNull()
	})
})

describe("daySendableAt", () => {
	const web = { service: "web", liveSince: at("2026-12-10T10:00:00Z") }
	const range = { fromDay: "2026-12-08", toDay: "2026-12-10", settled: true }

	it("is an hour after the day is over", () => {
		expect(daySendableAt([web], range, "2026-12-09")).toBe(at("2026-12-10T01:00:00Z"))
	})

	it("is an hour after the last service went live for the last day, once all are", () => {
		expect(daySendableAt([web], range, "2026-12-10")).toBe(at("2026-12-10T11:00:00Z"))
		const withSilent = [web, { service: "api", liveSince: null }]
		expect(daySendableAt(withSilent, range, "2026-12-10")).toBe(at("2026-12-11T01:00:00Z"))
	})
})

describe("daysOfRange", () => {
	it("lists each day once across a month's end", () => {
		expect(daysOfRange({ fromDay: "2026-11-29", toDay: "2026-12-02", settled: true })).toEqual([
			"2026-11-29",
			"2026-11-30",
			"2026-12-01",
			"2026-12-02",
		])
	})
	it("is empty when the range has not begun", () => {
		expect(daysOfRange({ fromDay: "2026-12-02", toDay: "2026-12-01", settled: false })).toEqual([])
	})
})
