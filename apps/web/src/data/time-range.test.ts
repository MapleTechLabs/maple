import { DateTime } from "effect"
import { describe, expect, it } from "vitest"
import { resolveWindow } from "./time-range"

describe("resolveWindow", () => {
	it.each([true, false])("preserves an explicit subsecond window with snap = %s", (snap) => {
		const request = {
			startTime: "2026-12-01T00:00:00.100Z",
			endTime: "2026-12-01T00:00:00.800Z",
			preset: "1h",
			snap,
		}
		expect(resolveWindow(request, 0)).toEqual({
			startTime: "2026-12-01 00:00:00",
			endTime: "2026-12-01 00:00:01",
		})
	})

	it("keeps today positive during the first cache interval", () => {
		const now = DateTime.makeUnsafe("2026-12-01T00:00:07Z").epochMilliseconds
		expect(resolveWindow({ preset: "today", timeZone: "UTC", snap: true }, now)).toEqual({
			startTime: "2026-12-01 00:00:00",
			endTime: "2026-12-01 00:00:07",
		})
	})

	it("keeps the capped Berlin week stable until a refresh requests the actual clock", () => {
		const now = DateTime.makeUnsafe("2026-10-25T22:30:01Z").epochMilliseconds
		const request = { preset: "7d", timeZone: "Europe/Berlin", snap: true }
		const first = resolveWindow(request, now)
		expect(first).toEqual({ startTime: "2026-10-18 22:30:00", endTime: "2026-10-25 22:30:00" })
		expect(resolveWindow(request, now + 1000)).toEqual(first)
		expect(resolveWindow({ ...request, snap: false }, now)).toEqual({
			startTime: "2026-10-18 22:30:01",
			endTime: "2026-10-25 22:30:01",
		})
	})
})
