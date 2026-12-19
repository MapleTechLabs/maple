import { describe, expect, it } from "vitest"
import { EMPTY_VALUE } from "@maple/ui/lib/empty-value"
import { formatValueByUnit } from "@maple/ui/lib/format"
import { chartUnitFromOtel, widgetUnitFromOtel } from "./otel-units"

describe("chartUnitFromOtel", () => {
	it("does not apply percentage formatting to an arbitrary dimensionless count", () => {
		expect(chartUnitFromOtel("1", "process.threads")).toBeUndefined()
		expect(chartUnitFromOtel("toString")).toBeUndefined()
	})

	it("reads a ratio as a percentage and a 0-100 value as-is", () => {
		expect(formatValueByUnit(0.42, chartUnitFromOtel("1", "system.memory.utilization"))).toBe("42.0%")
		expect(formatValueByUnit(42, chartUnitFromOtel("%"))).toBe("42.0%")
		expect(formatValueByUnit(42, chartUnitFromOtel("1", "container.cpu.utilization"))).toBe("42.0%")
	})

	it("formats OpenTelemetry units at the expected scale", () => {
		for (const [value, unit, expected] of [
			[1.5, "s", "1.50s"],
			[250, "ms", "250ms"],
			[90, "min", "1h 30m"],
			[2, "h", "2h"],
			[2048, "By", "2.0 KB"],
			[-2048, "By", "-2.0 KB"],
			[-2, "MiBy", "-2.1 MB"],
			[-2048, "By/s", "-2.0 KB/s"],
			[512, "MiBy", "537 MB"],
			[2, "KiBy", "2.0 KB"],
			[3, "kBy", "3.0 KB"],
			[1.5, "GiBy", "1.6 GB"],
			[42, "%", "42.0%"],
			[12, "{request}", "12"],
			[12.3456, "{request}/s", "12.346/s"],
			[0.25, "1/s", "0.25/s"],
			[2048, "By/s", "2.0 KB/s"],
			[21.5, "Cel", "21.5°C"],
			[50, "Hz", "50 Hz"],
			[2.4, "GHz", "2.4 GHz"],
			[100, "Mbit/s", "100 Mbit/s"],
			[Number.NaN, "Cel", EMPTY_VALUE],
			[7, "furlong", "7"],
		] as const) {
			expect(formatValueByUnit(value, chartUnitFromOtel(unit)), String(value) + " " + unit).toBe(
				expected,
			)
		}
	})
})

describe("widgetUnitFromOtel", () => {
	it("maps only supported widget units", () => {
		for (const [unit, expected] of [
			["s", "duration_s"],
			["By", "bytes"],
			["%", "percent_100"],
			["MiBy", undefined],
			["By/s", undefined],
			["Cel", undefined],
			["{request}", undefined],
		] as const) {
			expect(widgetUnitFromOtel(unit), unit).toBe(expected)
		}
	})
})
