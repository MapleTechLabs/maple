import { describe, expect, it } from "vitest"
import { FIXTURE_NOW, makeComponent, makeDays, makeSnapshot } from "./fixtures"
import { type BarMark, type CalendarEntry, dayTroubleShare, troublePercent } from "./history"
import { renderPage } from "./page"

const DAY = "2026-10-20"
const DAY_START = Date.UTC(2026, 9, 20)
const HOUR = 3_600_000

const mark = (status: BarMark["status"], startedAt: number, resolvedAt: number | null): BarMark => {
	const entry: CalendarEntry = {
		id: "i1",
		title: "Slow API",
		tone: status === "operational" ? "notice" : status,
		impact: "minor",
		kind: status === "maintenance" ? "maintenance" : "incident",
		status: "Resolved",
		listed: false,
		startedAt,
		resolvedAt,
		componentIds: [],
	}
	return { entry, status }
}

const bar = (checks: number, failures: number, downChecks = 0) => ({ day: DAY, checks, failures, downChecks })

describe("dayTroubleShare", () => {
	it("is the failed share of the day's checks", () => {
		expect(dayTroubleShare(bar(1440, 72), undefined, FIXTURE_NOW)).toBe(0.05)
		expect(dayTroubleShare(bar(1440, 0, 10), undefined, FIXTURE_NOW)).toBeCloseTo(10 / 1440)
	})

	it("takes the part of the day a degrading incident covered when that is larger", () => {
		const sixHours = mark("degraded", DAY_START + 2 * HOUR, DAY_START + 8 * HOUR)
		expect(dayTroubleShare(bar(1440, 0), sixHours, FIXTURE_NOW)).toBe(0.25)
	})

	it("clips an incident to the day and runs an ongoing one to now", () => {
		const spanning = mark("degraded", DAY_START - 5 * HOUR, DAY_START + 12 * HOUR)
		expect(dayTroubleShare(bar(1440, 0), spanning, FIXTURE_NOW)).toBe(0.5)
		const ongoing = mark("degraded", DAY_START + 18 * HOUR, null)
		expect(dayTroubleShare(bar(1440, 0), ongoing, DAY_START + 21 * HOUR)).toBe(0.125)
	})

	it("ignores maintenance and incidents with no impact", () => {
		const planned = mark("maintenance", DAY_START, DAY_START + 12 * HOUR)
		expect(dayTroubleShare(bar(1440, 0), planned, FIXTURE_NOW)).toBe(0)
		const notice = mark("operational", DAY_START, DAY_START + 12 * HOUR)
		expect(dayTroubleShare(bar(1440, 0), notice, FIXTURE_NOW)).toBe(0)
	})

	it("rounds to one decimal of a percent", () => {
		expect(troublePercent(10 / 1440)).toBe(0.7)
	})
})

describe("degraded and outage bars", () => {
	it("size the strip to the share of the day that went wrong, in the markup and the paging data", () => {
		const html = renderPage(
			makeSnapshot({
				components: [
					makeComponent(0, { days: makeDays(FIXTURE_NOW, { 88: "degraded", 89: "down" }) }),
				],
			}),
			{ _tag: "live", updatedAt: FIXTURE_NOW },
			FIXTURE_NOW,
		)
		expect(html).toContain('<li class="d-degraded f5"')
		// 30 of 1440 checks down; the stylesheet keeps an outage at least a third of the bar.
		expect(html).toContain('<li class="d-down f2_1"')
		expect(html).toContain('"fills":{"1c4c9b8e-6f2a-4d1e-9a5b-2f6c8d7e1a01":{"88":5,"89":2.1}}')
		// A rule in the nonce'd stylesheet, since the page's CSP blocks style attributes.
		expect(html).toContain(".f5{--f:5%}.f2_1{--f:2.1%}")
		expect(html).not.toContain(' style="')
	})
})
