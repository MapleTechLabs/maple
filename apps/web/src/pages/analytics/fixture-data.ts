// The web analytics page's fixture data: one week of a small shop's traffic, its AI visits and
// its Search Console numbers. Shared by the parity baselines, the tests and the lab.
import type { SearchConsoleIntegrationStatus } from "@maple/domain/http"
import { Number as Num, Array as Arr } from "effect"
import type { SignalPresences } from "@maple/views/data/signal-presence"
import type { Breakdowns } from "../../kit/AnalyticsFilterRail"

export const FIXTURE_WINDOW = { startTime: "2026-09-25 00:00:00", endTime: "2026-10-01 12:00:00" }
/** The window's end, as the page's clock reads it. */
export const FIXTURE_NOW = Date.UTC(2026, 9, 1, 12)

export const PRESENT: SignalPresences = { sessions: { status: "present", lastSeenMs: FIXTURE_NOW } }
export const ABSENT: SignalPresences = { sessions: { status: "absent", lastSeenMs: null } }

export const BREAKDOWNS: Breakdowns = {
	referrerHosts: [
		{ name: "www.google.com", count: 63 },
		{ name: "news.ycombinator.com", count: 9 },
		{ name: "chatgpt.com", count: 4 },
	],
	countries: [
		{ name: "US", count: 70 },
		{ name: "DE", count: 31 },
	],
	deviceTypes: [
		{ name: "desktop", count: 109 },
		{ name: "mobile", count: 72 },
	],
	browsers: [
		{ name: "Chrome", count: 120 },
		{ name: "Safari", count: 61 },
	],
	operatingSystems: [{ name: "macOS", count: 90 }],
	languages: [{ name: "en-US", count: 140 }],
	utmSources: [{ name: "newsletter", count: 12 }],
	utmMediums: [{ name: "email", count: 12 }],
	utmCampaigns: [],
	entryPaths: [
		{ name: "/", count: 40 },
		{ name: "/pricing", count: 22 },
	],
	exitPaths: [{ name: "/checkout", count: 18 }],
	hosts: [{ name: "shop.acme.test", count: 181 }],
}

export const EVENTS = [
	{ name: "signup", events: 41, sessions: 38 },
	{ name: "checkout_started", events: 22, sessions: 20 },
]

export const LIVE = { visitors: 3, sessions: 4, windowSeconds: 300 }

export const SUMMARY = {
	visitors: 181,
	sessions: 181,
	newSessions: 101,
	bouncedSessions: 31,
	identifiedSessions: 181,
	unknownHistorySessions: 0,
	avgDurationMs: 262_000,
	botSessions: 0,
	botShare: null,
	coverage: 1,
	bounceRate: 0.17,
}

export const PREVIOUS_SUMMARY = { ...SUMMARY, visitors: 150, sessions: 160, newSessions: 90, bounceRate: 0.2 }

/** Every agent's sessions, bots included: a fifth of them are crawlers. */
export const BOT_MIX = { ...SUMMARY, sessions: 226, botSessions: 45, botShare: 0.2 }

const DAYS = ["2026-09-25", "2026-09-26", "2026-09-27", "2026-09-28", "2026-09-29", "2026-09-30"]

export const TIMESERIES = Arr.map(DAYS, (day, index) => ({
	bucket: `${day} 00:00:00`,
	visitors: Num.sum(20, Num.multiply(index, 5)),
	sessions: Num.sum(22, Num.multiply(index, 5)),
	newSessions: Num.sum(12, Num.multiply(index, 2)),
	bouncedSessions: 4,
	identifiedSessions: Num.sum(22, Num.multiply(index, 5)),
	unknownHistorySessions: 0,
	avgDurationMs: Num.sum(240_000, Num.multiply(index, 4_000)),
}))

export const PAGEVIEWS = Arr.map(DAYS, (day, index) => ({
	bucket: `${day} 00:00:00`,
	pageViews: Num.sum(80, Num.multiply(index, 9)),
	sessions: Num.sum(22, Num.multiply(index, 5)),
}))

export const PREVIOUS_PAGEVIEWS = Arr.map(DAYS, (day, index) => ({
	bucket: `${day} 00:00:00`,
	pageViews: Num.sum(70, Num.multiply(index, 6)),
	sessions: Num.sum(20, Num.multiply(index, 4)),
}))

export const PAGES = [
	{ host: "shop.acme.test", pagePath: "/", pageViews: 240, sessions: 120 },
	{ host: "shop.acme.test", pagePath: "/pricing", pageViews: 96, sessions: 64 },
]

export const TRACE_SAMPLES = [
	{
		traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
		spanId: "00f067aa0ba902b7",
		timestamp: "2026-09-30 14:02:11",
		serviceName: "storefront",
		userId: "user_42",
		visitorId: "visitor_7",
	},
]

export const AI_REFERRALS = [
	{ bucket: "2026-09-26 00:00:00", product: "ChatGPT", sessions: 6 },
	{ bucket: "2026-09-28 00:00:00", product: "ChatGPT", sessions: 9 },
	{ bucket: "2026-09-29 00:00:00", product: "Perplexity", sessions: 3 },
]

export const PREVIOUS_AI_REFERRALS = [{ bucket: "2026-09-20 00:00:00", product: "ChatGPT", sessions: 5 }]

export const AI_CRAWLERS = {
	crawlers: [
		{ crawler: "GPTBot", requests: 340, failedRequests: 12, pages: 48, lastSeen: "2026-10-01 09:12:00" },
		{
			crawler: "ClaudeBot",
			requests: 120,
			failedRequests: 0,
			pages: 30,
			lastSeen: "2026-09-30 22:40:00",
		},
	],
	formats: [
		{
			format: "html" as const,
			requests: 400,
			failedRequests: 12,
			pages: 60,
			crawlers: ["GPTBot", "ClaudeBot"],
		},
		{ format: "llms" as const, requests: 60, failedRequests: 0, pages: 1, crawlers: ["ClaudeBot"] },
	],
	pages: [
		{
			host: "shop.acme.test",
			path: "/docs/setup",
			requests: 88,
			crawlers: ["GPTBot", "ClaudeBot"],
			lastSeen: "2026-10-01 09:12:00",
		},
	],
}

export const EMPTY_AI_CRAWLERS = { crawlers: [], formats: [], pages: [] }

type StatusWire = typeof SearchConsoleIntegrationStatus.Encoded
type SiteWire = StatusWire["sites"][number]

export const searchSite = (overrides: Partial<SiteWire> = {}): SiteWire => ({
	id: "0190f2b3-0000-7000-8000-000000000001",
	siteUrl: "sc-domain:acme.dev",
	permissionLevel: "siteOwner",
	enabled: true,
	watermarkDate: "2026-09-29",
	backfillDate: "2026-06-01",
	lastSyncedAt: FIXTURE_NOW,
	lastError: null,
	...overrides,
})

export const searchStatus = (overrides: Partial<StatusWire> = {}): StatusWire => ({
	configured: true,
	connected: true,
	accountEmail: "owner@acme.dev",
	connectedByUserId: null,
	revoked: false,
	sites: [searchSite()],
	...overrides,
})

export const NOT_CONNECTED = searchStatus({ connected: false, accountEmail: null, sites: [] })

const METRICS = { clicks: 120, impressions: 4000, ctr: 0.03, position: 7.4 }

export const SEARCH_OVERVIEW = { ...METRICS, previous: { ...METRICS, clicks: 100, position: 8.1 } }
export const SEARCH_TIMESERIES = [
	{ date: "2026-09-27", ...METRICS, clicks: 30 },
	{ date: "2026-09-28", ...METRICS },
]
export const SEARCH_QUERIES = [
	{ query: "opentelemetry tracing", ...METRICS },
	{ query: "acme pricing", ...METRICS, clicks: 40, impressions: 600 },
]
export const SEARCH_LANDING = [
	{
		page: "https://acme.dev/docs/tracing",
		host: "acme.dev",
		path: "/docs/tracing",
		...METRICS,
		sessions: 96,
		bounceRate: 0.41,
		conversions: null,
	},
]
export const EMPTY_SEARCH_OVERVIEW = {
	clicks: 0,
	impressions: 0,
	ctr: 0,
	position: 0,
	previous: { clicks: 0, impressions: 0, ctr: 0, position: 0 },
}
