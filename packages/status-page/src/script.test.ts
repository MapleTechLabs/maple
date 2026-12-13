import { badChecks, type StatusPageDayBar } from "@maple/domain/status-page"
import { describe, expect, it } from "vitest"
import { FIXTURE_NOW, fixtureComponentId, makeComponent, makeDays, makeSnapshot } from "./fixtures"
import { dayTitle, formatDateTime, formatDay, formatPercent } from "./format"
import {
	calendarEntries,
	calendarMonthCount,
	fillClass,
	monthBefore,
	monthCells,
	monthLabel,
	shiftDay,
	windowBounds,
	windowCount,
} from "./history"
import { DAY_STATE_LETTER, PAGE_SCRIPT_LOGIC } from "./script"
import { DateTime, Array as Arr, Record as Rec } from "effect"

interface ScriptLogic {
	readonly shift: (day: string, offset: number) => string
	readonly mlabel: (day: string) => string
	readonly fday: (day: string) => string
	readonly bounds: (length: number, page: number) => { from: number; to: number }
	readonly state: (letter: string) => string
	readonly tip: (
		day: string,
		counts: ReadonlyArray<number> | 0,
		entry: { readonly tone: string; readonly title: string } | null,
	) => string
	readonly pct: (percent: number) => string
	readonly fcls: (percent: number) => string
	readonly bad: (counts: ReadonlyArray<number>) => number
	readonly cells: (year: number, month: number) => ReadonlyArray<number>
	readonly mback: (day: string, back: number) => string
	readonly stamp: (
		year: number,
		month: number,
		date: number,
		hours: number,
		minutes: number,
		zone: string,
		currentYear: number,
	) => string
}

// The shipped script source, evaluated as the browser would, to hold it to the server's answers.
// oxlint-disable-next-line typescript/no-implied-eval -- evaluates the shipped inline script source on purpose.
const logic: ScriptLogic = new Function(
	`${PAGE_SCRIPT_LOGIC}return{shift,mlabel,fday,bounds,state,tip,pct,fcls,bad,cells,mback,stamp}`,
)()

describe("the script's uptime count", () => {
	it("counts a day's bad checks as the server's uptime does", () => {
		const bars = [
			{ day: "2026-10-28", checks: 1440, failures: 72, downChecks: 0 },
			{ day: "2026-10-28", checks: 1440, failures: 30, downChecks: 30 },
			// A passing check taken while the monitor recovers.
			{ day: "2026-10-28", checks: 100, failures: 1, downChecks: 4 },
			{ day: "2026-10-28", checks: 1440, failures: 0, downChecks: 0 },
		]
		for (const bar of bars) {
			expect(logic.bad([bar.checks, bar.failures, bar.downChecks])).toBe(badChecks(bar))
		}
	})
})

describe("the script's fill classes", () => {
	it("name each strip height as the server's stylesheet does", () => {
		for (const percent of [0, 0.7, 2.1, 5, 33.3, 99.9, 100]) {
			expect(logic.fcls(percent)).toBe(fillClass(percent))
		}
	})
})

const DAYS = ["2026-10-28", "2026-03-01", "2024-02-29", "2026-01-01", "2025-12-31"]
const counts = (bar: StatusPageDayBar): ReadonlyArray<number> | 0 =>
	bar.checks === 0 ? 0 : [bar.checks, bar.failures, bar.downChecks]

describe("page script logic", () => {
	it("moves days and labels them as the server does, across months, years and leap days", () => {
		for (const day of DAYS) {
			for (const offset of [-400, -90, -1, 0, 1, 31]) {
				expect(logic.shift(day, offset)).toBe(shiftDay(day, offset))
			}
			expect(logic.mlabel(day)).toBe(monthLabel(day))
			expect(logic.fday(day)).toBe(formatDay(day))
		}
	})

	it("pages windows of 90 days back from the newest", () => {
		expect(windowBounds(365, 0)).toEqual({ from: 275, to: 365 })
		expect(windowBounds(365, 4)).toEqual({ from: -85, to: 5 })
		for (const page of [0, 1, 2, 3, 4]) {
			expect(logic.bounds(365, page)).toEqual(windowBounds(365, page))
		}
	})

	it("titles each bar, with the incident or maintenance marked on it, and rounds uptime, as the server does", () => {
		const bars = makeDays(FIXTURE_NOW, { 0: "none", 1: "degraded", 2: "down" })
		const marked = [
			undefined,
			{ tone: "maintenance", title: "Database upgrade" },
			{ tone: "partial_outage", title: "Elevated API errors" },
		]
		for (const bar of bars.slice(0, 4)) {
			for (const entry of marked) {
				expect(logic.tip(bar.day, counts(bar), entry ?? null)).toBe(dayTitle(bar, entry))
			}
		}
		// 624 of 625 up is 99.84, which float error puts just below it.
		for (const percent of [100, 99.999, 99.97, 99.9, (624 / 625) * 100, 50, 0]) {
			expect(logic.pct(percent)).toBe(formatPercent(percent))
		}
	})

	it("reads back every day state the server writes, and a day before the history as no data", () => {
		for (const [state, letter] of Rec.toEntries(DAY_STATE_LETTER)) {
			expect(logic.state(letter)).toBe(state)
		}
		expect(logic.state("")).toBe("none")
	})

	it("lays out Monday-first month grids and steps back through months as the server does", () => {
		// October 2026 starts on a Thursday and has 31 days.
		const october = monthCells(2026, 10)
		expect(october.slice(0, 4)).toEqual([0, 0, 0, 1])
		expect(october).toHaveLength(35)
		expect(Arr.filter(october, (date) => date > 0)).toHaveLength(31)
		// February 2021 starts on a Monday and fills exactly four weeks.
		expect(monthCells(2021, 2)).toHaveLength(28)
		for (const [year, month] of [
			[2026, 10],
			[2021, 2],
			[2024, 2],
			[2026, 6],
		] as const) {
			expect(logic.cells(year, month)).toEqual(monthCells(year, month))
		}
		for (const back of [0, 1, 9, 10, 12, 13]) {
			expect(logic.mback("2026-10-28", back)).toBe(monthBefore("2026-10-28", back))
		}
		expect(monthBefore("2026-10-28", 10)).toBe("2025-12")
	})
})

describe("local times", () => {
	it("writes a time as the server does, in the zone it is given", () => {
		const at = DateTime.toDateUtc(DateTime.makeUnsafe(Date.UTC(2025, 2, 9, 7, 5)))
		expect(
			logic.stamp(
				at.getUTCFullYear(),
				at.getUTCMonth(),
				at.getUTCDate(),
				at.getUTCHours(),
				at.getUTCMinutes(),
				"UTC",
				2026,
			),
		).toBe(formatDateTime(at.getTime()))
	})

	it("leaves out the current year and a zone it could not name", () => {
		expect(logic.stamp(2026, 10, 11, 14, 5, "CET", 2026)).toBe("Nov 11, 14:05 CET")
		expect(logic.stamp(2026, 10, 11, 14, 5, "", 2026)).toBe("Nov 11, 14:05")
	})
})

describe("history bounds", () => {
	it("pages back only as far as the oldest day checked or marked by an incident", () => {
		const unchecked = (count: number) =>
			Rec.fromEntries(Array.from({ length: count }, (_, index) => [String(index), "none" as const]))
		const withDays = (blank: number) =>
			makeSnapshot({
				components: [makeComponent(0, { days: makeDays(FIXTURE_NOW, unchecked(blank), 365) })],
			}).components
		expect(windowCount([], [], FIXTURE_NOW)).toBe(1)
		expect(windowCount(withDays(365), [], FIXTURE_NOW)).toBe(1)
		expect(windowCount(withDays(275), [], FIXTURE_NOW)).toBe(1)
		expect(windowCount(withDays(274), [], FIXTURE_NOW)).toBe(2)
		expect(windowCount(withDays(0), [], FIXTURE_NOW)).toBe(5)
		// Checked only lately, but an incident 200 days ago colours a bar three windows back.
		const oldIncident = makeSnapshot({
			components: [makeComponent(0, { days: makeDays(FIXTURE_NOW, unchecked(335), 365) })],
			incidentHistory: [
				{
					id: "old",
					title: "Old outage",
					kind: "incident",
					impact: "major",
					startedAt: FIXTURE_NOW - 200 * 86_400_000,
					resolvedAt: FIXTURE_NOW - 200 * 86_400_000 + 3_600_000,
					componentIds: [fixtureComponentId(0)],
				},
			],
		})
		expect(windowCount(oldIncident.components, [], FIXTURE_NOW)).toBe(1)
		expect(windowCount(oldIncident.components, calendarEntries(oldIncident), FIXTURE_NOW)).toBe(3)
	})

	it("offers the months back to the one holding the oldest day of history", () => {
		// 365 days back from Oct 28, 2026 reaches Oct 29, 2025.
		expect(calendarMonthCount("2026-10-28")).toBe(13)
		expect(calendarMonthCount("2026-12-31")).toBe(12)
	})
})
