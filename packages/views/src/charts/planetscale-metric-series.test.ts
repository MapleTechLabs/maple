import { describe, expect, it } from "vitest"
import { formatWithAbsolute } from "./planetscale-metric-series"

describe("formatWithAbsolute", () => {
	it("rides the absolute bytes beside the percent", () => {
		expect(formatWithAbsolute(72, 69.4e9, "storageUsedPercent")).toBe("72% · 69.4 GB")
		expect(formatWithAbsolute(63, 1.4e9, "memMaxPercent")).toBe("63% · 1.4 GB")
		// Decimal units, as PlanetScale bills storage.
		expect(formatWithAbsolute(72, 100e9, "storageUsedPercent")).toBe("72% · 100 GB")
	})

	it("leaves CPU percent-only and a missing figure alone", () => {
		expect(formatWithAbsolute(41, 2, "cpuMaxPercent")).toBe("41%")
		expect(formatWithAbsolute(72, null, "storageUsedPercent")).toBe("72%")
		expect(formatWithAbsolute(120, 5, "replicaLagMaxSeconds")).toBe("2m")
	})
})
