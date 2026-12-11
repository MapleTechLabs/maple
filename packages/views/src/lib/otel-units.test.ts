import { describe, expect, it } from "vitest"
import { EMPTY_VALUE } from "@maple/ui/lib/empty-value"
import { formatValueByUnit, scaledUnit } from "@maple/ui/lib/format"
import { chartUnitFromOtel, widgetUnitFromOtel } from "./otel-units"

describe("chartUnitFromOtel", () => {
	it.each([
		["ns", "", "duration_ns"],
		["us", "", "duration_us"],
		["ms", "", "duration_ms"],
		["s", "", "duration_s"],
		[" s ", "", "duration_s"],
		["By", "", "bytes"],
		["bytes", "", "bytes"],
		["%", "", "percent_100"],
		["1", "system.cpu.utilization", "percent"],
		["1", "process.cpu.usage", "percent"],
		["1", "process.threads", undefined],
		["1", "container.cpu.utilization", "percent_100"],
		["1", "container.memory.percent", "percent_100"],
		["{request}", "", undefined],
		["{request}/s", "", scaledUnit("number", 1, "/s")],
		["1/s", "", scaledUnit("number", 1, "/s")],
		["{operation}/min", "", scaledUnit("number", 1, "/min")],
		["By/s", "", scaledUnit("bytes", 1, "/s")],
		["KiBy/s", "", scaledUnit("bytes", 1024, "/s")],
		["bit/s", "", scaledUnit("number", 1, " bit/s")],
		["kBy", "", scaledUnit("bytes", 1000)],
		["MBy", "", scaledUnit("bytes", 1_000_000)],
		["GBy", "", scaledUnit("bytes", 1_000_000_000)],
		["KiBy", "", scaledUnit("bytes", 1024)],
		["MiBy", "", scaledUnit("bytes", 1_048_576)],
		["GiBy", "", scaledUnit("bytes", 1_073_741_824)],
		["min", "", scaledUnit("duration_s", 60)],
		["h", "", scaledUnit("duration_s", 3600)],
		["d", "", scaledUnit("duration_s", 86_400)],
		["Cel", "", scaledUnit("number", 1, "°C")],
		["Hz", "", scaledUnit("number", 1, " Hz")],
		["W", "", scaledUnit("number", 1, " W")],
		["furlong", "", undefined],
		["furlong/s", "", undefined],
		["By/furlong", "", undefined],
		["", "", undefined],
		["toString", "", undefined],
	])("maps %j (metric %j) to %j", (unit, metricName, expected) => {
		expect(chartUnitFromOtel(unit, metricName)).toBe(expected)
	})

	it("reads a ratio as a percentage and a 0-100 value as-is", () => {
		expect(formatValueByUnit(0.42, chartUnitFromOtel("1", "system.memory.utilization"))).toBe("42.0%")
		expect(formatValueByUnit(42, chartUnitFromOtel("%"))).toBe("42.0%")
		expect(formatValueByUnit(42, chartUnitFromOtel("1", "container.cpu.utilization"))).toBe("42.0%")
	})

	it.each([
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
	])("formats %j %s as %j", (value, unit, expected) => {
		expect(formatValueByUnit(value, chartUnitFromOtel(unit))).toBe(expected)
	})
})

describe("widgetUnitFromOtel", () => {
	it.each([
		["s", "duration_s"],
		["By", "bytes"],
		["%", "percent_100"],
		["MiBy", undefined],
		["By/s", undefined],
		["Cel", undefined],
		["{request}", undefined],
	])("a saved widget takes %j as the catalogued %j", (unit, expected) => {
		expect(widgetUnitFromOtel(unit)).toBe(expected)
	})
})
