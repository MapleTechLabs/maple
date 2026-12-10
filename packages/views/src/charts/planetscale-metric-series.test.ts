import { describe, expect, it } from "vitest"
import { formatWithAbsolute } from "./planetscale-metric-series"

describe("formatWithAbsolute", () => {
	it("rides the absolute bytes beside the percent", () => {
		expect(formatWithAbsolute(72, 69.4e9, "storageUsedPercent")).toBe("72% · 69.4 GB")
		expect(formatWithAbsolute(63, 1.5 * 2 ** 30, "memMaxPercent")).toBe("63% · 1.5 GB")
		// Decimal units, as PlanetScale bills storage.
		expect(formatWithAbsolute(72, 100e9, "storageUsedPercent")).toBe("72% · 100 GB")
	})

	it("names the instance's cores beside the CPU percent", () => {
		expect(formatWithAbsolute(41, 0.5, "cpuMaxPercent")).toBe("41% · 1/2 vCPU")
		expect(formatWithAbsolute(41, 2, "cpuMaxPercent")).toBe("41% · 2 vCPU")
		expect(formatWithAbsolute(41, null, "cpuMaxPercent")).toBe("41%")
	})

	it("leaves a missing figure alone", () => {
		expect(formatWithAbsolute(72, null, "storageUsedPercent")).toBe("72%")
	})
})
