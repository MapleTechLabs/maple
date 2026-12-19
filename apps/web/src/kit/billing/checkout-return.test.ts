import { expect, it } from "vitest"
import { buildCheckoutSuccessUrl, withoutCheckoutReturn } from "./checkout-return"

it("checkout-return", () => {
	// adds the marker to the page URL without losing the existing search
	expect
		.soft(buildCheckoutSuccessUrl("https://app.maple.dev/quick-start?redirect_url=%2F"))
		.toBe("https://app.maple.dev/quick-start?redirect_url=%2F&checkout=complete")

	// strips the marker and keeps the rest of the search
	expect.soft(withoutCheckoutReturn({ tab: "billing", checkout: "complete" })).toEqual({ tab: "billing" })
	expect.soft(withoutCheckoutReturn({ redirect_url: "/" })).toEqual({ redirect_url: "/" })
})
