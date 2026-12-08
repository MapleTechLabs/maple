import { describe, expect, it } from "vitest"
import { buildCheckoutSuccessUrl, withoutCheckoutReturn } from "./checkout-return"

describe("checkout-return", () => {
	it("adds the marker to the page URL without losing the existing search", () => {
		expect(buildCheckoutSuccessUrl("https://app.maple.dev/quick-start?redirect_url=%2F")).toBe(
			"https://app.maple.dev/quick-start?redirect_url=%2F&checkout=complete",
		)
	})

	it("strips the marker and keeps the rest of the search", () => {
		expect(withoutCheckoutReturn({ tab: "billing", checkout: "complete" })).toEqual({ tab: "billing" })
		expect(withoutCheckoutReturn({ redirect_url: "/" })).toEqual({ redirect_url: "/" })
	})
})
