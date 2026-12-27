import { String as Str } from "effect"
import { describe, expect, it } from "vitest"
import { costWindow } from "./cost-page"

const days = (window: { readonly startTime: string; readonly endTime: string }) => [
	Str.slice(0, 10)(window.startTime),
	Str.slice(0, 10)(window.endTime),
]
const NOW = Date.UTC(2026, 11, 27, 12)

describe("costWindow", () => {
	it("keeps a picked range on the dates it was picked as", () => {
		const picked = { preset: "30d", snap: true }
		// December 1 to 7, as the picker writes it in each zone.
		expect(
			days(
				costWindow(
					{
						...picked,
						startTime: "2026-12-01 05:00:00",
						endTime: "2026-12-08 04:59:59",
						timeZone: "America/New_York",
					},
					NOW,
				),
			),
		).toEqual(["2026-12-01", "2026-12-07"])
		expect(
			days(
				costWindow(
					{
						...picked,
						startTime: "2026-11-30 23:00:00",
						endTime: "2026-12-07 22:59:59",
						timeZone: "Europe/Berlin",
					},
					NOW,
				),
			),
		).toEqual(["2026-12-01", "2026-12-07"])
	})

	it("reads the same days for a preset in every zone", () => {
		const of = (timeZone: string) => days(costWindow({ preset: "30d", snap: true, timeZone }, NOW))
		expect(of("America/New_York")).toEqual(of("UTC"))
		expect(of("Europe/Berlin")).toEqual(of("UTC"))
	})
})
