import { describe, expect, it } from "vitest"

import { logVolumeFilters } from "./log-explorer-reads"

describe("logVolumeFilters", () => {
	it("sends the body search to the histogram, so its bars count what the stream lists", () => {
		expect(logVolumeFilters({ search: "timeout", serviceNames: ["api"] })).toMatchObject({
			search: "timeout",
			serviceNames: ["api"],
		})
	})

	it("sends the severity floor too", () => {
		expect(logVolumeFilters({ minSeverity: 13 })).toMatchObject({ minSeverity: 13 })
	})
})
