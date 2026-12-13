import { describe, expect, it } from "vitest"
import { ANY_SERIES, formatSeriesValue, formatValueWithUnit } from "./infra-chart-units"

describe("formatSeriesValue", () => {
	const memory = { unit: "bytes", totals: { [ANY_SERIES]: 16 * 2 ** 30 } } as const

	it("adds the figure a share is of", () => {
		expect(formatSeriesValue(0.5, "percent", "used", memory)).toBe("50% · 8.0 GB")
		expect(
			formatSeriesValue(0.25, "percent", "busy", { unit: "cores", totals: { [ANY_SERIES]: 8 } }),
		).toBe("25% · 2 cores")
	})

	it("takes each series' own total over the shared one", () => {
		const mounts = { unit: "bytes", totals: { "/": 100 * 2 ** 30, [ANY_SERIES]: 2 ** 30 } } as const
		expect(formatSeriesValue(0.5, "percent", "/", mounts)).toBe("50% · 50.0 GB")
		expect(formatSeriesValue(0.5, "percent", "/boot", mounts)).toBe("50% · 512 MB")
	})

	it("leaves a share alone without a total, and any other unit untouched", () => {
		expect(formatSeriesValue(0.5, "percent", "/", { unit: "bytes", totals: { "/data": 2 ** 30 } })).toBe(
			"50%",
		)
		expect(
			formatSeriesValue(0.5, "percent", "used", { unit: "bytes", totals: { [ANY_SERIES]: 0 } }),
		).toBe("50%")
		expect(formatSeriesValue(0.5, "percent", "used", undefined)).toBe("50%")
		expect(formatSeriesValue(2, "load", "value", memory)).toBe(formatSeriesValue(2, "load", "value"))
	})
})

describe("formatValueWithUnit", () => {
	it("reads billed storage in decimal units, memory in binary", () => {
		expect(formatValueWithUnit(100e9, "storage_bytes")).toBe("100 GB")
		expect(formatValueWithUnit(100e9, "bytes")).toBe("93.1 GB")
	})
})
