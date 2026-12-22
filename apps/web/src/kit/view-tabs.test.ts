import { expect, it } from "vitest"
import { shownTimeSearch } from "./view-tabs"

it("a page on its default range hands that range on, and a picked one as it is", () => {
	expect(shownTimeSearch({}, "24h")).toEqual({ timePreset: "24h" })
	expect(shownTimeSearch({ timePreset: "6h" }, "24h")).toEqual({ timePreset: "6h" })
	const custom = { startTime: "2026-10-23 08:00:00", endTime: "2026-10-23 10:00:00" }
	expect(shownTimeSearch(custom, "24h")).toEqual(custom)
})
