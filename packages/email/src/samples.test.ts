import { describe, expect, it } from "vitest"
import { renderAlertNotification } from "./alert-notification"
import {
	alertNotificationProps,
	criticalDigestProps,
	healthyDigestProps,
	multiEnvDigestProps,
	quietWebAnalyticsDigestProps,
	scopedDigestProps,
	watchDigestProps,
	webAnalyticsDigestProps,
} from "./samples"
import { renderWebAnalyticsDigest } from "./web-analytics-digest"
import { renderWeeklyDigest } from "./weekly-digest"

const variants = [
	{
		name: "weekly-digest-healthy",
		html: () => renderWeeklyDigest(healthyDigestProps),
		contains: ["Acme Corp", "api-gateway", "Mar 24"],
	},
	{
		name: "weekly-digest-watch",
		html: () => renderWeeklyDigest(watchDigestProps),
		contains: [watchDigestProps.orgName, watchDigestProps.dateRange.start],
	},
	{
		name: "weekly-digest-critical",
		html: () => renderWeeklyDigest(criticalDigestProps),
		contains: [criticalDigestProps.orgName, criticalDigestProps.dateRange.start],
	},
	{
		name: "weekly-digest-multi-env",
		html: () => renderWeeklyDigest(multiEnvDigestProps),
		contains: [multiEnvDigestProps.orgName, multiEnvDigestProps.dateRange.start],
	},
	{
		name: "weekly-digest-scoped",
		html: () => renderWeeklyDigest(scopedDigestProps),
		contains: [scopedDigestProps.orgName, scopedDigestProps.dateRange.start],
	},
	{
		name: "web-analytics-digest",
		html: () => renderWebAnalyticsDigest(webAnalyticsDigestProps),
		contains: [webAnalyticsDigestProps.orgName, webAnalyticsDigestProps.dateRange.start],
	},
	{
		name: "web-analytics-digest-quiet",
		html: () => renderWebAnalyticsDigest(quietWebAnalyticsDigestProps),
		contains: [quietWebAnalyticsDigestProps.orgName, quietWebAnalyticsDigestProps.dateRange.start],
	},
	{
		name: "alert-notification",
		html: () => renderAlertNotification(alertNotificationProps),
		contains: [alertNotificationProps.ruleName, alertNotificationProps.eventLabel],
	},
]

describe("sample emails", () => {
	it.each(variants)("$name renders complete email HTML", ({ html, contains }) => {
		const rendered = html()
		expect(rendered).toContain("<!DOCTYPE html")
		expect(rendered).toContain("</html>")
		for (const marker of contains) {
			expect(rendered).toContain(marker)
		}
	})
})
