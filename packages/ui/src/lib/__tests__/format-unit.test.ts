import { describe, expect, it } from "vitest"
import { EMPTY_VALUE } from "../empty-value"
import { axisTickFormatter, currencyUnit, formatValueByUnit, scaledUnit } from "../format"

describe("formatValueByUnit", () => {
	it("percent expects a 0–1 fraction and scales it by 100", () => {
		expect(formatValueByUnit(0.042, "percent")).toBe("4.2%")
	})

	it("percent_100 expects 0–100 and does not scale", () => {
		expect(formatValueByUnit(4.2, "percent_100")).toBe("4.2%")
	})

	/**
	 * A chart fence carrying 0–1 fractions under a `percent` unit normalises onto
	 * `percent_100`, so every tick and the readout above them arrived here as a
	 * hundredth of a percent — and `toFixed(1)` rendered each of them `0.0%`. The
	 * axis then said the series was flat zero.
	 */
	it("never renders a non-zero rate as a flat 0.0%", () => {
		expect(formatValueByUnit(0.031, "percent_100")).toBe("0.031%")
		expect(formatValueByUnit(0.0031, "percent_100")).toBe("0.0031%")
		expect(formatValueByUnit(0.00031, "percent")).toBe("0.031%")
		expect(formatValueByUnit(0, "percent_100")).toBe("0.0%")
	})

	it("the two percent tokens are 100x apart on the same input", () => {
		expect(formatValueByUnit(0.5, "percent")).toBe("50.0%")
		expect(formatValueByUnit(0.5, "percent_100")).toBe("0.5%")
	})

	it("an uncatalogued unit renders as a bare number — the failure mode this catalog guards", () => {
		expect(formatValueByUnit(1234, "GB")).toBe(formatValueByUnit(1234, undefined))
	})
})

describe("money units", () => {
	it("prints a currency unit as money, keeping two significant digits under a cent", () => {
		const unit = currencyUnit("eur")
		expect(formatValueByUnit(13.051, unit)).toBe("€13.05")
		expect(formatValueByUnit(0.0637, unit)).toBe("€0.06")
		expect(formatValueByUnit(0.00637, unit)).toBe("€0.0064")
	})

	it("leaves a value plain when the currency is not an ISO code", () => {
		expect(currencyUnit("")).toBeUndefined()
		expect(formatValueByUnit(13.051, currencyUnit(""))).toBe(formatValueByUnit(13.051))
	})

	it("drops cents from ticks a whole unit apart and keeps them on finer ones", () => {
		const unit = currencyUnit("USD")
		expect(axisTickFormatter(unit, [0, 40])(10)).toBe("$10")
		expect(axisTickFormatter(unit, [0, 0.4])(0.1)).toBe("$0.10")
		expect(axisTickFormatter(unit, [0, 40])(0)).toBe("0")
	})
})

describe("scaled units", () => {
	it.each([
		[512, scaledUnit("bytes", 1_048_576), "537 MB"],
		[2, scaledUnit("bytes", 1024), "2.0 KB"],
		[-2, scaledUnit("bytes", 1024), "-2.0 KB"],
		[-1500, "bytes", "-1.5 KB"],
		[0, "bytes", "0 B"],
		[90, scaledUnit("duration_s", 60), "1h 30m"],
		[2048, scaledUnit("bytes", 1, "/s"), "2.0 KB/s"],
		[12.3456, scaledUnit("number", 1, "/s"), "12.346/s"],
		[21.5, scaledUnit("number", 1, "°C"), "21.5°C"],
		[50, scaledUnit("number", 1, " Hz"), "50 Hz"],
	])("reads %j in %j as %j", (value, unit, expected) => {
		expect(formatValueByUnit(value, unit)).toBe(expected)
	})

	it("scales the axis before picking its ticks' unit, and keeps the suffix off the zero tick", () => {
		const mebibytes = axisTickFormatter(scaledUnit("bytes", 1_048_576), [0, 4])
		expect(mebibytes(1)).toBe("1.0 MB")
		expect(mebibytes(0)).toBe("0")
		expect(axisTickFormatter(scaledUnit("duration_s", 60), [0, 4])(1)).toBe("1.0m")
		expect(axisTickFormatter(scaledUnit("number", 1, "/s"), [0, 40])(10)).toBe("10/s")
		expect(axisTickFormatter(scaledUnit("number", 1, "/s"), [0, 40])(Number.NaN)).toBe(EMPTY_VALUE)
	})

	it("a malformed scaled unit is a plain number", () => {
		expect(formatValueByUnit(1234, "scaled:bytes:nope:")).toBe(formatValueByUnit(1234))
		expect(formatValueByUnit(1234, "scaled:bytes")).toBe(formatValueByUnit(1234))
	})
})
