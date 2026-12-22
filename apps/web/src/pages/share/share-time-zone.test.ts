import { describe, expect, test } from "vitest"
import { entryModel, type SharedDashboard, type ShareSearchValue } from "./def"
import { resolveShareWindow } from "./logic"

// 05:00 in Los Angeles and 21:00 in Tokyo, both on 2026-10-01.
const NOW = Date.parse("2026-10-01T12:00:00Z")
const LA = "America/Los_Angeles"
const TOKYO = "Asia/Tokyo"

const board = (savedRange: string): SharedDashboard => ({
	mode: "public",
	scope: "dashboard",
	embeddable: true,
	dashboard: {
		id: "dash_1",
		name: "Platform overview",
		timeRange: { type: "relative", value: savedRange },
		widgets: [],
		sections: [],
	},
})

/** The share page opened in a `pageTimeZone` page with `search`, its clock read at `nowMs`. */
const windowOf = (search: ShareSearchValue, pageTimeZone: string, savedRange = "1h", nowMs = NOW) =>
	resolveShareWindow({ ...entryModel, nowMs }, search, board(savedRange), pageTimeZone)

describe("share link time zone", () => {
	test.each(["1w", "7d"])("%s from Los Angeles opened in Tokyo starts at Los Angeles midnight", (range) => {
		expect(windowOf({ range, tz: LA }, TOKYO)?.startTime).toBe("2026-09-25 07:00:00")
	})

	test("formats explicit ?from/?to bounds in the link's timezone", () => {
		const window = windowOf({ from: "2026-10-01 06:00:00", to: "2026-10-01 08:00:00", tz: LA }, TOKYO)
		expect(window?.label).toBe("Sep 30, 23:00 - Oct 1, 01:00")
	})

	test("asks for a drag-zoomed link's ISO bounds in the format the share API takes", () => {
		const window = windowOf({ from: "2026-10-01T06:00:00.000Z", to: "2026-10-01T08:00:00.000Z" }, TOKYO)
		expect(window).toMatchObject({ startTime: "2026-10-01 06:00:00", endTime: "2026-10-01 08:00:00" })
	})
})
