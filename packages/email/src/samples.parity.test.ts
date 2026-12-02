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

/**
 * Every sample email as sent, held to the markup the templates produced when Foldkit rendered them. A change
 * to the template renderer must leave these byte for byte, or update one with a reason.
 */
const variants = [
	{ name: "weekly-digest-healthy", html: () => renderWeeklyDigest(healthyDigestProps) },
	{ name: "weekly-digest-watch", html: () => renderWeeklyDigest(watchDigestProps) },
	{ name: "weekly-digest-critical", html: () => renderWeeklyDigest(criticalDigestProps) },
	{ name: "weekly-digest-multi-env", html: () => renderWeeklyDigest(multiEnvDigestProps) },
	{ name: "weekly-digest-scoped", html: () => renderWeeklyDigest(scopedDigestProps) },
	{ name: "web-analytics-digest", html: () => renderWebAnalyticsDigest(webAnalyticsDigestProps) },
	{
		name: "web-analytics-digest-quiet",
		html: () => renderWebAnalyticsDigest(quietWebAnalyticsDigestProps),
	},
	{ name: "alert-notification", html: () => renderAlertNotification(alertNotificationProps) },
]

describe("sample emails", () => {
	it.each(variants)("$name matches its baseline", async ({ name, html }) => {
		await expect(html()).toMatchFileSnapshot(`./__parity__/${name}.html`)
	})
})
