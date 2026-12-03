import { describe, expect, it } from "vitest"
import { renderAlertNotification } from "./alert-notification"
import { EMAIL_BRANDS } from "./brand"
import { alertNotificationProps, healthyDigestProps, webAnalyticsDigestProps } from "./samples"
import { renderWebAnalyticsDigest } from "./web-analytics-digest"
import { renderWeeklyDigest } from "./weekly-digest"

const UNFILLED = /\[\[#?[A-Za-z0-9_]+\]\]/

describe("email branding", () => {
	it("signs a Maple org's alert as Maple, with its mark", () => {
		const html = renderAlertNotification(alertNotificationProps)
		expect(html).not.toMatch(UNFILLED)
		expect(html).toContain(EMAIL_BRANDS.maple.markSrc)
		expect(html).toContain("Open in Maple")
		expect(html).toContain("Maple Alerts")
	})

	it("signs a Safesight org's alert as Safesight, with no trace of the Maple mark", () => {
		const html = renderAlertNotification({ ...alertNotificationProps, brand: "safesight" })
		expect(html).not.toMatch(UNFILLED)
		expect(html).toContain(EMAIL_BRANDS.safesight.markSrc)
		expect(html).toContain("Open in Safesight")
		expect(html).toContain("Safesight Alerts")
		expect(html).not.toContain(EMAIL_BRANDS.maple.markSrc)
		expect(html).not.toContain("Maple")
	})

	it("drops the Powered by line from a Safesight org's digests and keeps it for Maple", () => {
		const maple = renderWeeklyDigest(healthyDigestProps)
		expect(maple).toContain("Powered by")
		for (const html of [
			renderWeeklyDigest({ ...healthyDigestProps, brand: "safesight" }),
			renderWebAnalyticsDigest({ ...webAnalyticsDigestProps, brand: "safesight" }),
		]) {
			expect(html).not.toMatch(UNFILLED)
			expect(html).not.toContain("Powered by")
			expect(html).toContain(EMAIL_BRANDS.safesight.markSrc)
			expect(html).toContain("Unsubscribe")
		}
	})
})
