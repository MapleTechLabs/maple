import { describe, expect, it } from "vitest"
import { renderAlertNotification } from "./alert-notification"
import type { EmailBrand } from "./brand"
import { alertNotificationProps, healthyDigestProps, webAnalyticsDigestProps } from "./samples"
import { renderWebAnalyticsDigest } from "./web-analytics-digest"
import { renderWeeklyDigest } from "./weekly-digest"

const UNFILLED = /\[\[#?[A-Za-z0-9_]+\]\]/
const ACME: EmailBrand = { name: "Acme", markSrc: "https://app.acme.test/mark.png" }

describe("email branding", () => {
	it("signs a product's alert with its name and mark, powered by Maple", () => {
		const html = renderAlertNotification({ ...alertNotificationProps, brand: ACME })
		expect(html).not.toMatch(UNFILLED)
		expect(html).toContain("https://app.acme.test/mark.png")
		expect(html).toContain("Open in Acme")
		expect(html).toContain("Acme Alerts · Powered by Maple")
		expect(html).not.toContain("maple-mark-amber")
	})

	it("keeps a product's digests powered by Maple, linking to Maple's site", () => {
		for (const html of [
			renderWeeklyDigest({ ...healthyDigestProps, brand: ACME }),
			renderWebAnalyticsDigest({ ...webAnalyticsDigestProps, brand: ACME }),
		]) {
			expect(html).not.toMatch(UNFILLED)
			expect(html).toContain('Powered by <a href="https://maple.dev"')
			expect(html).toContain("https://app.acme.test/mark.png")
			expect(html).toContain("Unsubscribe")
		}
	})
})
