import { describe, expect, it } from "vitest"
import { brandIdOf } from "./brand"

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
