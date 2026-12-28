import { describe, expect, it } from "vitest"
import { quietWebAnalyticsDigestProps, webAnalyticsDigestProps } from "./samples"
import { renderWebAnalyticsDigest } from "./web-analytics-digest"
import { deriveWebAnalyticsHeadline, fmtDuration, hasWebAnalyticsContent } from "./web-analytics-digest-core"

it("renderWebAnalyticsDigest", () => {
	{
		// fills every token and renders each section
		const html = renderWebAnalyticsDigest(webAnalyticsDigestProps)
		expect.soft(html).not.toMatch(/\[\[#?[A-Za-z0-9_]+\]\]/)
		for (const text of ["Top pages", "Top sources", "AI traffic"]) {
			expect.soft(html).toContain(text)
		}
		for (const text of ["ChatGPT", "GPTBot", "https://maple.dev/email/icons/chatgpt.png"]) {
			expect.soft(html).toContain(text)
		}
	}
	{
		// says so when there is no AI traffic, and drops the crawler tile without the table
		const html = renderWebAnalyticsDigest(quietWebAnalyticsDigestProps)
		expect.soft(html).not.toMatch(/\[\[#?[A-Za-z0-9_]+\]\]/)
		expect.soft(html).toContain("No visits from AI assistants and no AI crawler fetches this week.")
		expect.soft(html).not.toMatch(/>\s*Crawler fetches\s*</)
		expect.soft(html).toContain("n/a")
	}
	{
		// escapes page paths
		const html = renderWebAnalyticsDigest({
			...webAnalyticsDigestProps,
			topPages: [{ icon: null, label: "/<script>", value: 10, share: 1 }],
		})
		expect.soft(html).toContain("/&lt;script&gt;")
		expect.soft(html).not.toContain("/<script>")
	}
})

it("leads with page views when the site keeps no visitor id", () => {
	const { headline, subject } = deriveWebAnalyticsHeadline({
		...webAnalyticsDigestProps,
		summary: {
			...webAnalyticsDigestProps.summary,
			visitors: { value: 0, delta: { kind: "none" } },
			pageViews: { value: 4_200, delta: { kind: "pct", value: 12 } },
		},
	})
	expect.soft(headline).toBe("4.2K page views this week, up 12.0% on last week.")
	expect.soft(subject).toContain("Web analytics · 4.2K page views (↑ 12.0%)")
})

it("deriveWebAnalyticsHeadline", () => {
	{
		// leads the standout with AI referrals and puts the trend in the subject
		const { headline, standout, subject } = deriveWebAnalyticsHeadline(webAnalyticsDigestProps)
		expect.soft(headline).toBe("12.5K visitors this week, up 18.2% on last week.")
		expect.soft(standout).toBe("ChatGPT sent 410 visits.")
		expect.soft(subject).toBe("Acme Corp · Web analytics · 12.5K visitors (↑ 18.2%)")
	}
	{
		// falls back to the top page and stays quiet about an unquantified trend
		const { headline, standout, subject } = deriveWebAnalyticsHeadline(quietWebAnalyticsDigestProps)
		// Under the base a percentage needs, the count stands alone: 84 may be double last week.
		expect.soft(headline).toBe("84 visitors this week.")
		expect.soft(standout).toBe("Top page: / (150 views).")
		expect.soft(subject).toBe("Tiny Blog · Web analytics · 84 visitors")
	}
	{
		// an empty last week is not a first: the delta reaches back one week only
		const { headline, standout } = deriveWebAnalyticsHeadline({
			...quietWebAnalyticsDigestProps,
			summary: {
				...quietWebAnalyticsDigestProps.summary,
				visitors: { value: 84, delta: { kind: "new" } },
			},
			ai: {
				...quietWebAnalyticsDigestProps.ai,
				referrals: {
					sessions: 3,
					delta: { kind: "new" },
					byProduct: [{ label: "ChatGPT", icon: null, value: 3, share: 1, delta: { kind: "new" } }],
				},
			},
		})
		expect.soft(headline).toBe("84 visitors this week, up from none last week.")
		expect.soft(standout).toBe("ChatGPT sent 3 visits, after none last week.")
	}
})

describe("hasWebAnalyticsContent", () => {
	const noBrowserData = {
		...quietWebAnalyticsDigestProps,
		summary: {
			...quietWebAnalyticsDigestProps.summary,
			visitors: { value: 0, delta: { kind: "none" } },
			pageViews: { value: 0, delta: { kind: "none" } },
		},
	} satisfies typeof quietWebAnalyticsDigestProps

	it("is false without browser SDK data, even when AI crawlers hit the site", () => {
		// Crawler fetches are server spans: they exist without the browser SDK.
		expect
			.soft(
				hasWebAnalyticsContent({
					...noBrowserData,
					ai: {
						referrals: { sessions: 0, delta: { kind: "none" }, byProduct: [] },
						crawlers: { requests: 5_000, delta: { kind: "new" }, byCrawler: [] },
					},
				}),
			)
			.toBe(false)

		// is true once the browser SDK reports visits
		expect.soft(hasWebAnalyticsContent(quietWebAnalyticsDigestProps)).toBe(true)
	})
})

describe("fmtDuration", () => {
	it("formats seconds, minutes and hours", () => {
		expect(fmtDuration(41_000)).toBe("41s")
		expect(fmtDuration(154_000)).toBe("2m 34s")
		expect(fmtDuration(120_000)).toBe("2m")
		expect(fmtDuration(3_900_000)).toBe("1h 5m")
	})
})
