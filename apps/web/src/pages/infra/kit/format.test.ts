import { describe, expect, it } from "vitest"
import {
	capacityFraction,
	deriveHostStatus,
	formatBusyCores,
	formatBytesOfAllocatable,
	formatBytesUsedOfTotal,
	formatCoresOfAllocatable,
	formatCoresUsedOfLimit,
	formatShareOfLimit,
	podAbsolute,
	formatUtilizationPercent,
	severityLevel,
} from "./format"
import { DateTime, Option, Array as Arr } from "effect"

describe("deriveHostStatus", () => {
	const now = Option.getOrUndefined(DateTime.make("2026-04-24T12:00:00Z"))?.epochMilliseconds ?? Number.NaN

	it("returns active for recent last-seen (under 60s)", () => {
		expect(deriveHostStatus("2026-04-24T11:59:45Z", now)).toBe("active")
	})

	it("returns idle when last-seen is past 2x scrape interval but under 10x", () => {
		expect(deriveHostStatus("2026-04-24T11:58:30Z", now)).toBe("idle")
	})

	it("returns ended when last-seen is older than 10x scrape interval", () => {
		expect(deriveHostStatus("2026-04-24T11:55:00Z", now)).toBe("ended")
	})

	it("returns ended for a malformed ISO string", () => {
		expect(deriveHostStatus("not-a-date", now)).toBe("ended")
	})
})

describe("severityLevel", () => {
	it("returns ok below 60%", () => {
		expect(severityLevel(0)).toBe("ok")
		expect(severityLevel(0.59)).toBe("ok")
	})

	it("returns warn between 60% and 90%", () => {
		expect(severityLevel(0.6)).toBe("warn")
		expect(severityLevel(0.89)).toBe("warn")
	})

	it("returns crit at or above 90%", () => {
		expect(severityLevel(0.9)).toBe("crit")
		expect(severityLevel(1)).toBe("crit")
	})

	it("returns ok for non-finite input", () => {
		expect(severityLevel(Number.NaN)).toBe("ok")
	})
})

describe("node capacity", () => {
	it("keeps the utilization when allocatable was collected", () => {
		expect(capacityFraction(0.25, 4)).toBe(0.25)
	})

	it("is NaN when allocatable was not collected, so it renders a dash", () => {
		expect(capacityFraction(0, 0)).toBeNaN()
	})

	it("formats cores against allocatable", () => {
		expect(formatCoresOfAllocatable(0.4231, 3.92)).toBe("0.423 / 3.92 cores")
		expect(formatCoresOfAllocatable(0.4231, 0)).toBe("0.423 cores")
		expect(formatCoresOfAllocatable(10.4, 16)).toBe("10.4 / 16 cores")
	})

	it("formats memory against allocatable", () => {
		expect(formatBytesOfAllocatable(3 * 1024 ** 3, 16 * 1024 ** 3)).toBe("3.0 GB / 16.0 GB")
		expect(formatBytesOfAllocatable(3 * 1024 ** 3, 0)).toBe("3.0 GB")
	})
})

describe("figures beside the percents", () => {
	it("give no figure for an absent core count or memory bytes", () => {
		expect(formatBusyCores(0.94, 8)).toBe("7.52 / 8 cores")
		expect(formatBusyCores(0.94, undefined)).toBeUndefined()
		expect(formatBytesUsedOfTotal(9.9 * 1024 ** 3, 16 * 1024 ** 3)).toBe("9.9 GB / 16.0 GB")
		expect(formatBytesUsedOfTotal(undefined, 16 * 1024 ** 3)).toBeUndefined()
		expect(formatBytesUsedOfTotal(3 * 1024 ** 3, undefined)).toBe("3.0 GB")
	})

	// A pod name in two clusters: usage from one, the share and limit from the other. The figure follows the share.
	it("read a share of a limit as that share of the limit, not as usage from other samples", () => {
		const limit = 768 * 1024 ** 2
		expect(formatShareOfLimit(0.5, limit, formatBytesUsedOfTotal, 36 * 1024 ** 2)).toBe("384 MB / 768 MB")
		expect(formatShareOfLimit(0.25, 2, formatCoresUsedOfLimit, 0.9)).toBe("0.5 / 2 cores")
		expect(formatShareOfLimit(0.5, 0, formatBytesUsedOfTotal, 36 * 1024 ** 2)).toBe("36.0 MB")
		expect(formatShareOfLimit(0.5, undefined, formatCoresUsedOfLimit, 0)).toBeUndefined()
	})

	// A pod chart reads its divisor from the summary: none for usage, none for a divisor never derived.
	it("give a pod chart the limit or request it divides by, and nothing it cannot", () => {
		const summary = { cpuLimitCores: 2, memoryRequestBytes: 0 }
		expect(podAbsolute("cpu_limit", summary)).toEqual({ unit: "cores", totals: { "*": 2 } })
		expect(podAbsolute("memory_request", summary)).toBeUndefined()
		expect(podAbsolute("cpu_usage", summary)).toBeUndefined()
		expect(podAbsolute("cpu_limit", null)).toBeUndefined()
	})
})

describe("formatUtilizationPercent", () => {
	it("keeps one decimal under 10% and drops trailing zeros", () => {
		expect(Arr.map([0.017, 0.008, 0.06, 0.2, 0.0004, 0], formatUtilizationPercent)).toEqual([
			"1.7%",
			"0.8%",
			"6%",
			"20%",
			"<0.1%",
			"0%",
		])
	})

	it("rounds a value that reaches 10% to a whole number", () => {
		expect(formatUtilizationPercent(0.0996)).toBe("10%")
	})
})
