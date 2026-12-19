import { describe, expect, it } from "vitest"
import { DateTime, Array as Arr, Schema, String as Str } from "effect"
import {
	AlertMaintenanceSchedule,
	maintenanceOccurrences,
	maintenanceSilenceReason,
	maintenanceWindowCoversSeries,
	type AlertMaintenanceScheduleWeekly,
	type MaintenanceWeekday,
} from "./alert-maintenance-windows"

const ms = (iso: string) => Date.parse(iso)
const isoRanges = (ranges: ReadonlyArray<{ startsAtMs: number; endsAtMs: number }>) =>
	Arr.map(ranges, (r) => [
		DateTime.formatIso(DateTime.makeUnsafe(r.startsAtMs)),
		DateTime.formatIso(DateTime.makeUnsafe(r.endsAtMs)),
	])

const weekly = (
	timeZone: string,
	days: ReadonlyArray<MaintenanceWeekday>,
	startTime: string,
	durationMinutes: number,
): AlertMaintenanceScheduleWeekly => ({ _tag: "weekly", timeZone, days, startTime, durationMinutes })

describe("maintenanceOccurrences: weekly", () => {
	it("opens on every listed day across a week", () => {
		const schedule = weekly("UTC", ["mon", "wed", "fri"], "10:00", 60)
		expect(
			isoRanges(
				maintenanceOccurrences(schedule, ms("2026-11-02T00:00:00Z"), ms("2026-11-09T00:00:00Z")),
			),
		).toEqual([
			["2026-11-02T10:00:00.000Z", "2026-11-02T11:00:00.000Z"],
			["2026-11-04T10:00:00.000Z", "2026-11-04T11:00:00.000Z"],
			["2026-11-06T10:00:00.000Z", "2026-11-06T11:00:00.000Z"],
		])
	})
})

describe("AlertMaintenanceSchedule", () => {
	const decode = Schema.decodeUnknownExit(AlertMaintenanceSchedule)
	const valid = {
		_tag: "weekly",
		timeZone: "Europe/Berlin",
		days: ["sat"],
		startTime: "02:00",
		durationMinutes: 60,
	}

	it("accepts a weekly schedule in an IANA zone and a one-off window", () => {
		expect(decode(valid)._tag).toBe("Success")
		expect(
			decode({ _tag: "once", startsAt: "2026-11-07T10:00:00.000Z", endsAt: "2026-11-07T11:00:00.000Z" })
				._tag,
		).toBe("Success")
	})

	it("rejects invalid maintenance schedules", () => {
		for (const [_label, input] of [
			["an unknown time zone", { ...valid, timeZone: "Mars/Olympus" }],
			["no days", { ...valid, days: [] }],
			["a repeated day", { ...valid, days: ["sat", "sat"] }],
			["a malformed start time", { ...valid, startTime: "24:00" }],
			["a duration under 5 minutes", { ...valid, durationMinutes: 4 }],
			["a duration over a week", { ...valid, durationMinutes: 7 * 24 * 60 + 1 }],
			[
				"a one-off window that ends before it starts",
				{ _tag: "once", startsAt: "2026-11-07T10:00:00Z", endsAt: "2026-11-07T09:00:00Z" },
			],
			[
				"a one-off window over 30 days",
				{ _tag: "once", startsAt: "2026-11-01T00:00:00Z", endsAt: "2026-12-02T00:00:00Z" },
			],
		] as const) {
			expect.soft(decode(input)._tag, String(_label)).toBe("Failure")
		}
	})
})

describe("maintenanceWindowCoversSeries", () => {
	it("covers a series named by service and environment, empty lists meaning all", () => {
		expect(maintenanceWindowCoversSeries({ services: ["checkout"] }, "checkout", "prod")).toBe(true)
		expect(maintenanceWindowCoversSeries({ services: ["checkout"] }, "cart", "prod")).toBe(false)
		expect(maintenanceWindowCoversSeries({ environments: ["staging"] }, "cart", "staging")).toBe(true)
		expect(
			maintenanceWindowCoversSeries(
				{ services: ["checkout"], environments: ["prod"] },
				"checkout",
				"staging",
			),
		).toBe(false)
	})
})

describe("maintenanceSilenceReason", () => {
	it("names the window and keeps within the silence reason limit", () => {
		expect(maintenanceSilenceReason("DB vacuum", null)).toBe("Maintenance: DB vacuum")
		expect(maintenanceSilenceReason("DB vacuum", "weekly")).toBe("Maintenance: DB vacuum (weekly)")
		expect(maintenanceSilenceReason(Str.repeat(120)("x"), Str.repeat(400)("y")).length).toBe(500)
	})
})
