import { expect, it } from "vitest"
import { renderAlertNotification } from "./alert-notification"
import type { EmailBrand } from "./brand"
import { alertNotificationProps, healthyDigestProps, webAnalyticsDigestProps } from "./samples"
import { renderWebAnalyticsDigest } from "./web-analytics-digest"
import { renderWeeklyDigest } from "./weekly-digest"

const UNFILLED = /\[\[#?[A-Za-z0-9_]+\]\]/
const ACME: EmailBrand = { name: "Acme", markSrc: "https://app.acme.test/mark.png" }

it("email branding", () => {
	{
		// signs a product's alert with its own name and mark, never Maple's
		const html = renderAlertNotification({ ...alertNotificationProps, brand: ACME })
		expect.soft(html).not.toMatch(UNFILLED)
		expect.soft(html).toContain("https://app.acme.test/mark.png")
		expect.soft(html).toContain("Open in Acme")
		expect.soft(html).toContain("Acme Alerts")
		expect.soft(html).not.toContain("Maple")
		expect.soft(html).not.toContain("maple-mark-amber")
	}
	{
		// ends a product's digests with its own name, linking to its app, never Maple's
		const baseUrl = "https://app.acme.test"
		for (const html of [
			renderWeeklyDigest({ ...healthyDigestProps, baseUrl, brand: ACME }),
			renderWebAnalyticsDigest({ ...webAnalyticsDigestProps, baseUrl, brand: ACME }),
		]) {
			expect.soft(html).not.toMatch(UNFILLED)
			expect.soft(html).not.toContain("Powered by")
			expect.soft(html).toMatch(/<a href="https:\/\/app\.acme\.test" target="_blank"[^>]*>Acme<\/a> · /)
			expect.soft(html).toContain("https://app.acme.test/mark.png")
			expect.soft(html).toContain("Unsubscribe")
		}
	}
	{
		// keeps Maple's digests powered by Maple, linking to its dashboard
		const html = renderWeeklyDigest(healthyDigestProps)
		expect.soft(html).toMatch(/Powered by <a[^>]*>Maple<\/a>/)
	}
})
