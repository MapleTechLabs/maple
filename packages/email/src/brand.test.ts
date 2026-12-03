import { describe, expect, it } from "vitest"
import { renderAlertNotification } from "./alert-notification"
import type { EmailBrand } from "./brand"
import { alertNotificationProps, healthyDigestProps, webAnalyticsDigestProps } from "./samples"
import { renderWebAnalyticsDigest } from "./web-analytics-digest"
import { renderWeeklyDigest } from "./weekly-digest"

const UNFILLED = /\[\[#?[A-Za-z0-9_]+\]\]/
const ACME: EmailBrand = { name: "Acme", markSrc: "https://app.acme.test/mark.png" }

describe("email branding", () => {
	it("signs a product's alert with its own name and mark, never Maple's", () => {
		const html = renderAlertNotification({ ...alertNotificationProps, brand: ACME })
		expect(html).not.toMatch(UNFILLED)
		expect(html).toContain("https://app.acme.test/mark.png")
		expect(html).toContain("Open in Acme")
		expect(html).toContain("Acme Alerts")
		expect(html).not.toContain("Maple")
		expect(html).not.toContain("maple-mark-amber")
	})

	it("ends a product's digests with its own name, linking to its app, never Maple's", () => {
		const baseUrl = "https://app.acme.test"
		for (const html of [
			renderWeeklyDigest({ ...healthyDigestProps, baseUrl, brand: ACME }),
			renderWebAnalyticsDigest({ ...webAnalyticsDigestProps, baseUrl, brand: ACME }),
		]) {
			expect(html).not.toMatch(UNFILLED)
			expect(html).not.toContain("Powered by")
			expect(html).toMatch(/<a href="https:\/\/app\.acme\.test" target="_blank"[^>]*>Acme<\/a> · /)
			expect(html).toContain("https://app.acme.test/mark.png")
			expect(html).toContain("Unsubscribe")
		}
	})

	it("keeps Maple's digests powered by Maple, linking to its dashboard", () => {
		const html = renderWeeklyDigest(healthyDigestProps)
		expect(html).toMatch(/Powered by <a[^>]*>Maple<\/a>/)
	})
})
