import { describe, expect, it } from "vitest"
import { brandIdOf, organizationBrandOf, organizationCreationMetadata } from "./brand"
import { organizationHomeRegion } from "./organization-regions"
import { organizationFeatureFlagsFrom } from "./organization-feature-flags"

describe("brandIdOf", () => {
	it("builds Safesight only when the setting names it, in any case and spacing", () => {
		expect(brandIdOf("safesight")).toBe("safesight")
		expect(brandIdOf(" SafeSight ")).toBe("safesight")
	})

	it("falls back to Maple for a missing, empty or unknown setting", () => {
		expect(brandIdOf(undefined)).toBe("maple")
		expect(brandIdOf("")).toBe("maple")
		expect(brandIdOf("safe-sight")).toBe("maple")
	})
})

describe("an organization's brand", () => {
	it("a Safesight org is created with its brand beside its region, and reads back as Safesight", () => {
		const metadata = organizationCreationMetadata("eu", "safesight")
		expect(metadata).toEqual({ regions: ["eu"], brand: "safesight" })
		expect(organizationBrandOf(metadata)).toBe("safesight")
		expect(organizationHomeRegion(metadata)).toBe("eu")
	})

	it("a Maple org writes no brand, so it reads as Maple like every org made before brands", () => {
		const metadata = organizationCreationMetadata("us", "maple")
		expect(metadata).toEqual({ regions: ["us"] })
		expect(organizationBrandOf(metadata)).toBe("maple")
	})

	it("untrusted metadata with no brand, or a brand it does not know, is Maple", () => {
		for (const metadata of [null, "safesight", {}, { brand: "SafeSight" }, { brand: 1 }]) {
			expect(organizationBrandOf(metadata)).toBe("maple")
		}
	})

	it("a brand turns no rollout on: only the flag, or a plan, opens the security product", () => {
		expect(organizationFeatureFlagsFrom({ brand: "safesight" }).securityPosture).toBe(false)
		expect(organizationFeatureFlagsFrom({ securityposture: true }).securityPosture).toBe(true)
	})
})
