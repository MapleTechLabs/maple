import { expect, it } from "vitest"
import { buildCheckoutSuccessUrl, withoutCheckoutReturn } from "./checkout-return"

it("checkout-return", () => {
	// adds the marker to the page URL without losing the existing search
	expect
		.soft(buildCheckoutSuccessUrl("https://app.maple.dev/quick-start?redirect_url=%2F"))
		.toBe("https://app.maple.dev/quick-start?redirect_url=%2F&checkout=complete")

	// names the plan bought, for a buyer who already has one
	expect
		.soft(buildCheckoutSuccessUrl("https://app.maple.dev/settings/billing", "byoc"))
		.toBe("https://app.maple.dev/settings/billing?checkout=complete&checkout_plan=byoc")

	// strips the marker and keeps the rest of the search
	expect.soft(withoutCheckoutReturn({ tab: "billing", checkout: "complete" })).toEqual({ tab: "billing" })
	expect.soft(withoutCheckoutReturn({ checkout: "complete", checkout_plan: "byoc" })).toEqual({})
	expect.soft(withoutCheckoutReturn({ redirect_url: "/" })).toEqual({ redirect_url: "/" })
})
