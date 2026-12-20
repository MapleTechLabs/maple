import { describe, expect, it } from "vitest"
import {
	organizationHomeRegion,
	organizationRegionOpen,
	organizationRegionsFrom,
	organizationServedIn,
	parseMapleRegion,
} from "./organization-regions"

it("organizationRegionsFrom", () => {
	// treats an organization with no regions as US
	expect.soft(organizationRegionsFrom(undefined)).toEqual(["us"])
	expect.soft(organizationRegionsFrom({})).toEqual(["us"])
	expect.soft(organizationRegionsFrom({ regions: [] })).toEqual(["us"])

	// drops unknown and duplicate entries
	expect.soft(organizationRegionsFrom({ regions: ["mars", "eu", "eu", 3] })).toEqual(["eu"])
	expect.soft(organizationRegionsFrom({ regions: ["mars"] })).toEqual(["us"])
	expect.soft(organizationRegionsFrom({ regions: "eu" })).toEqual(["us"])
})

describe("organizationServedIn", () => {
	it("serves an organization only in its regions", () => {
		expect(organizationServedIn({}, "us")).toBe(true)
		expect(organizationServedIn({}, "eu")).toBe(false)
		expect(organizationServedIn({ regions: ["eu"] }, "eu")).toBe(true)
		expect(organizationServedIn({ regions: ["eu"] }, "us")).toBe(false)
		expect(organizationHomeRegion({ regions: ["eu"] })).toBe("eu")
	})
})

describe("parseMapleRegion", () => {
	it("defaults anything unrecognised to US", () => {
		expect(parseMapleRegion("eu")).toBe("eu")
		expect(parseMapleRegion(" EU ")).toBe("eu")
		expect(parseMapleRegion(undefined)).toBe("us")
		expect(parseMapleRegion("")).toBe("us")
		expect(parseMapleRegion("ap")).toBe("us")
	})
})

describe("organizationRegionOpen", () => {
	const now = Date.UTC(2026, 8, 23)
	const day = 24 * 60 * 60 * 1000

	it("is open for a new organization with no region", () => {
		expect.soft(organizationRegionOpen({}, now - day, now)).toBe(true)

		// is closed once a region is chosen, for old organizations, and without a creation time
		expect.soft(organizationRegionOpen({ regions: ["us"] }, now - day, now)).toBe(false)
		expect.soft(organizationRegionOpen({}, now - 8 * day, now)).toBe(false)
		expect.soft(organizationRegionOpen({}, undefined, now)).toBe(false)
	})
})
