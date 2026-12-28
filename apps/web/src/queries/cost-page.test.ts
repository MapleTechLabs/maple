import { describe, expect, it } from "vitest"
import { pickedDays, shownDays } from "../pages/cost/shared/derive"
import { costWindow } from "./cost-page"

const NOW = Date.UTC(2026, 11, 27, 12)
const DAYS = { startTime: "2026-12-01 00:00:00", endTime: "2026-12-07 23:59:59" }

describe("costWindow", () => {
	it("keeps a picked range on the dates it was picked as, for every viewer", () => {
		// December 1 to 7, as the picker writes it in each zone.
		const picked = {
			"America/New_York": { startTime: "2026-12-01 05:00:00", endTime: "2026-12-08 04:59:59" },
			"Asia/Tokyo": { startTime: "2026-11-30 15:00:00", endTime: "2026-12-07 14:59:59" },
		}
		expect(pickedDays(picked["America/New_York"], "America/New_York")).toEqual(DAYS)
		expect(pickedDays(picked["Asia/Tokyo"], "Asia/Tokyo")).toEqual(DAYS)
		// The picker opened again shows the dates that were picked.
		expect(shownDays(DAYS, "Asia/Tokyo")).toEqual(picked["Asia/Tokyo"])
		expect(costWindow({ preset: "30d", snap: true, ...DAYS }, NOW)).toEqual(DAYS)
	})

	it("reads whole UTC days from a link with other times", () => {
		const link = { startTime: "2026-12-01 05:00:00", endTime: "2026-12-07 04:59:59" }
		expect(costWindow({ preset: "30d", snap: true, ...link }, NOW)).toEqual(DAYS)
	})

	it("leaves a hand-edited time that does not parse", () => {
		const broken = { startTime: "soon", endTime: "later" }
		expect(shownDays(broken, "Asia/Tokyo")).toEqual(broken)
	})

	it("reads the preset's window for a link whose bounds do not parse", () => {
		const preset = costWindow({ preset: "30d", snap: true }, NOW)
		const link = (startTime: string, endTime: string) =>
			costWindow({ preset: "30d", snap: true, startTime, endTime }, NOW)
		expect(link("soon", "later")).toEqual(preset)
		expect(link("", "2026-12-07 23:59:59")).toEqual(preset)
	})

	it("leaves a preset without bounds", () => {
		expect(pickedDays({ startTime: undefined, endTime: undefined }, "Asia/Tokyo")).toEqual({
			startTime: undefined,
			endTime: undefined,
		})
	})
})
