import { badChecks, type StatusPageDayBar } from "@maple/domain/status-page"
import { describe, expect, it } from "vitest"
import { FIXTURE_NOW, makeDays } from "./fixtures"
import { dayTitle, formatDay, formatPercent } from "./format"
import { fillClass, monthBefore, monthCells, monthLabel, shiftDay, windowBounds } from "./history"
import { DAY_STATE_LETTER, PAGE_SCRIPT, PAGE_SCRIPT_LOGIC } from "./script"
import { Array as Arr, Number as Num, Record as Rec, String as Str } from "effect"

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
	readonly stale: (now: number, opened: number, updated: number, limit: number) => boolean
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
	`${PAGE_SCRIPT_LOGIC}return{shift,mlabel,fday,bounds,state,tip,pct,fcls,stale,bad,cells,mback,stamp}`,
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

describe("the script's reload", () => {
	it("fetches a fresh copy once the data goes stale, and retries a page that loaded stale", () => {
		const minute = 60_000
		const isDue = (now: number, opened: number, updated: number) =>
			logic.stale(now * minute, opened * minute, updated * minute, 5 * minute)
		// Opened with data a minute old: due once that data is over five minutes old.
		expect(isDue(4, 0, -1)).toBe(false)
		expect(isDue(4.5, 0, -1)).toBe(true)
		// Checks really are delayed: not at once, which would loop, but every five minutes.
		expect(isDue(0, 0, -30)).toBe(false)
		expect(isDue(5, 0, -30)).toBe(false)
		expect(isDue(5.5, 0, -30)).toBe(true)
	})
})

describe("the script's reload while someone reads", () => {
	// The shipped tick, on a page whose data is long stale.
	const reloads = (panel: { readonly hidden: boolean } | null) => {
		const lines = Arr.filter(Str.split("\n")(PAGE_SCRIPT), (line) =>
			/^function (tick|dayOpen)\(/.test(line),
		)
		let count = 0
		// oxlint-disable-next-line typescript/no-implied-eval -- evaluates the shipped inline script source on purpose.
		new Function(
			"document",
			"location",
			"navigator",
			`var u=0,o=0,s=1,W=0,C=0;function stale(){return true}function isOpen(){return false}function age(){return""}function times(){}${Arr.join(lines, "\n")};tick()`,
		)(
			{
				hidden: false,
				getElementById: (id: string) =>
					id === "cal-panel" ? panel : { hidden: true, textContent: "" },
			},
			{ reload: () => (count = Num.increment(count)) },
			{ onLine: true },
		)
		return count
	}
	it("waits while a calendar day is open", () => {
		expect(reloads(null)).toBe(1)
		expect(reloads({ hidden: true })).toBe(1)
		expect(reloads({ hidden: false })).toBe(0)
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

it("page script logic", () => {
	// moves days and labels them as the server does, across months, years and leap days
	for (const day of DAYS) {
		for (const offset of [-400, -90, -1, 0, 1, 31]) {
			expect.soft(logic.shift(day, offset)).toBe(shiftDay(day, offset))
		}
		expect.soft(logic.mlabel(day)).toBe(monthLabel(day))
		expect.soft(logic.fday(day)).toBe(formatDay(day))
	}

	// pages windows of 90 days back from the newest
	expect.soft(windowBounds(365, 0)).toEqual({ from: 275, to: 365 })
	expect.soft(windowBounds(365, 4)).toEqual({ from: -85, to: 5 })
	for (const page of [0, 1, 2, 3, 4]) {
		expect.soft(logic.bounds(365, page)).toEqual(windowBounds(365, page))
	}

	// titles each bar, with the incident or maintenance marked on it, and rounds uptime, as the server does
	const bars = makeDays(FIXTURE_NOW, { 0: "none", 1: "degraded", 2: "down" })
	const firstCheck = { day: "2026-10-28", checks: 1, failures: 0, downChecks: 0 }
	expect.soft(dayTitle(firstCheck, undefined)).toBe("Oct 28, 2026: No downtime, 1 check")
	const marked = [
		undefined,
		{ tone: "maintenance", title: "Database upgrade" },
		{ tone: "partial_outage", title: "Elevated API errors" },
	]
	for (const bar of [firstCheck, ...bars.slice(0, 4)]) {
		for (const entry of marked) {
			expect.soft(logic.tip(bar.day, counts(bar), entry ?? null)).toBe(dayTitle(bar, entry))
		}
	}
	// 624 of 625 up is 99.84, which float error puts just below it.
	for (const percent of [100, 99.999, 99.97, 99.9, (624 / 625) * 100, 50, 0]) {
		expect.soft(logic.pct(percent)).toBe(formatPercent(percent))
	}

	// reads back every day state the server writes, and a day before the history as no data
	for (const [state, letter] of Rec.toEntries(DAY_STATE_LETTER)) {
		expect.soft(logic.state(letter)).toBe(state)
	}
	expect.soft(logic.state("")).toBe("none")

	// lays out Monday-first month grids and steps back through months as the server does
	// October 2026 starts on a Thursday and has 31 days.
	const october = monthCells(2026, 10)
	expect.soft(october.slice(0, 4)).toEqual([0, 0, 0, 1])
	expect.soft(october).toHaveLength(35)
	expect.soft(Arr.filter(october, (date) => date > 0)).toHaveLength(31)
	// February 2021 starts on a Monday and fills exactly four weeks.
	expect.soft(monthCells(2021, 2)).toHaveLength(28)
	for (const [year, month] of [
		[2026, 10],
		[2021, 2],
		[2024, 2],
		[2026, 6],
	] as const) {
		expect.soft(logic.cells(year, month)).toEqual(monthCells(year, month))
	}
	for (const back of [0, 1, 9, 10, 12, 13]) {
		expect.soft(logic.mback("2026-10-28", back)).toBe(monthBefore("2026-10-28", back))
	}
	expect.soft(monthBefore("2026-10-28", 10)).toBe("2025-12")
})

describe("local times", () => {
	it("leaves out the current year and a zone it could not name", () => {
		expect(logic.stamp(2026, 10, 11, 14, 5, "CET", 2026)).toBe("Nov 11, 14:05 CET")
		expect(logic.stamp(2026, 10, 11, 14, 5, "", 2026)).toBe("Nov 11, 14:05")
	})
})
