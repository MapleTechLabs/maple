import { describe, expect, it } from "vitest"
import { parseEpochMs } from "./parse-epoch-ms"
import { resolveTimeRangeAt } from "./time-range"

describe("resolveTimeRangeAt", () => {
	it("retains a positive explicit window wholly inside one second", () => {
		expect(
			resolveTimeRangeAt(0, "2026-12-01T00:00:00.100Z", "2026-12-01T00:00:00.800Z", "1h", {}),
		).toEqual({
			startTime: "2026-12-01 00:00:00",
			endTime: "2026-12-01 00:00:01",
		})
	})
	it("keeps a snapped seven-day calendar key stable on a long day", () => {
		const read = (now: number) =>
			resolveTimeRangeAt(now, undefined, undefined, "7d", { timeZone: "Europe/Berlin" })
		const t = parseEpochMs("2026-10-25T22:30:01Z")
		expect(read(t)).toEqual(read(t + 1000))
	})
})
