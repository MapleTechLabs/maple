import { describe, expect, it } from "@effect/vitest"
import { infraWindowStart } from "./infra-partials"

describe("infraWindowStart", () => {
	it("rounds a long window's start down to the hour, so no raw edge reads its first day", () => {
		expect(infraWindowStart("2026-11-27 17:42:09", "2026-12-04 17:00:00")).toBe("2026-11-27 17:00:00")
		// Exactly six hours is long.
		expect(infraWindowStart("2026-12-04 11:00:01", "2026-12-04 17:00:01")).toBe("2026-12-04 11:00:00")
	})

	it("keeps a short window's start, where the far edge is a large share of it", () => {
		expect(infraWindowStart("2026-12-04 16:20:30", "2026-12-04 17:00:00")).toBe("2026-12-04 16:20:30")
		expect(infraWindowStart("2026-12-04 11:00:01", "2026-12-04 17:00:00")).toBe("2026-12-04 11:00:01")
	})
})
