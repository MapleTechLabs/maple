import type { SessionTag } from "@maple/domain/query-engine"
import type { SessionRow } from "../../pages/replays/session-row"
import type { ReplaysFacets } from "../../queries/replays-list"
import { DateTime, Number as Num, Array as Arr, String as Str } from "effect"

// The replays list fixture: a real day of the
// dogfood org: mostly bots, bounces and idle tabs, plus an errored bot and a live bounce.

const BASE: SessionRow = {
	sessionId: "",
	startTime: "",
	durationMs: 0,
	status: "ended",
	lastActivityAt: null,
	userId: null,
	userName: "",
	userEmail: "",
	groupId: "",
	groupName: "",
	urlInitial: "https://maple.dev/",
	browserName: "Chrome",
	osName: "macOS",
	deviceType: "desktop",
	country: "US",
	serviceName: "landing",
	pageViews: 1,
	clickCount: 0,
	errorCount: 0,
	traceCount: 0,
	recorded: "true",
	tags: ["engaged"],
}

type Fixture = Partial<SessionRow> & { readonly minutesAgo: number; readonly tags: ReadonlyArray<SessionTag> }

const FIXTURES: ReadonlyArray<Fixture> = [
	{ minutesAgo: 1, tags: ["bounce", "new_visitor"], status: "active", durationMs: null },
	{ minutesAgo: 5, tags: ["bounce"], country: "DE" },
	{
		minutesAgo: 16,
		tags: ["bounce", "signed_in"],
		userId: "user_39gP858vUksrA7uoGJ3Y9fa8sZM",
		groupName: "Superwall",
		urlInitial: "https://maple.dev/customers/superwall/",
		durationMs: 1_000,
		traceCount: 1,
	},
	{
		minutesAgo: 16,
		tags: ["bot"],
		urlInitial: "https://maple.dev/observability/",
		recorded: "false",
		country: "CN",
	},
	{
		minutesAgo: 19,
		tags: ["engaged", "signed_in"],
		userId: "user_2",
		userName: "David Granzin",
		userEmail: "david@maple.dev",
		groupName: "Maple",
		urlInitial: "https://app.maple.dev/replays",
		durationMs: 1_132_000,
		pageViews: 4,
		clickCount: 3,
		traceCount: 32,
		country: "DE",
	},
	{
		minutesAgo: 29,
		tags: ["bot"],
		urlInitial: "https://maple.dev/docs/integrations/github/",
		recorded: "false",
	},
	{ minutesAgo: 40, tags: ["bounce"] },
	{
		minutesAgo: 58,
		tags: ["bot"],
		urlInitial: "https://maple.dev/opentelemetry/",
		durationMs: 8_000,
		traceCount: 2,
	},
	{
		minutesAgo: 61,
		tags: ["bounce"],
		urlInitial: "https://maple.dev/compare/better-stack/",
		durationMs: 3_000,
	},
	{
		minutesAgo: 62,
		tags: ["bot"],
		urlInitial: "https://maple.dev/features/distributed-tracing/",
		recorded: "false",
	},
	{
		minutesAgo: 64,
		tags: ["engaged", "new_visitor"],
		urlInitial: "https://maple.dev/pricing/",
		userId: "user_4",
		userName: "Priya Raman",
		userEmail: "priya@superwall.com",
		groupName: "Superwall",
		durationMs: 338_000,
		pageViews: 6,
		clickCount: 14,
		traceCount: 4,
		country: "GB",
		browserName: "Safari",
	},
	{
		minutesAgo: 70,
		tags: ["idle"],
		urlInitial: "https://maple.dev/customers/superwall/",
		durationMs: 338_000,
	},
	{
		minutesAgo: 75,
		tags: ["bot"],
		urlInitial: "https://maple.dev/docs/",
		errorCount: 3,
		traceCount: 1,
		country: "SG",
	},
	{
		minutesAgo: 81,
		tags: ["bounce"],
		urlInitial: "https://maple.dev/features/ai-mcp-integration/",
		durationMs: 18_000,
	},
	{
		minutesAgo: 88,
		tags: ["glance"],
		urlInitial: "https://maple.dev/compare/datadog/",
		durationMs: 10_000,
		clickCount: 1,
	},
	{
		minutesAgo: 96,
		tags: ["engaged", "signed_in"],
		userId: "user_3",
		userName: "Ada Lovelace",
		userEmail: "ada@acme.com",
		groupName: "Acme Inc",
		urlInitial: "https://app.maple.dev/traces",
		durationMs: 2_950_000,
		pageViews: 22,
		clickCount: 131,
		errorCount: 2,
		traceCount: 88,
		deviceType: "desktop",
		browserName: "Firefox",
		country: "FR",
	},
	{ minutesAgo: 110, tags: ["bot"], urlInitial: "https://maple.dev/blog/", country: "US" },
	{
		minutesAgo: 118,
		tags: ["idle"],
		urlInitial: "https://maple.dev/",
		durationMs: 1_200_000,
		deviceType: "mobile",
	},
	{ minutesAgo: 121, tags: ["bounce"], deviceType: "mobile", browserName: "Safari" },
	{
		minutesAgo: 140,
		tags: ["engaged", "signed_in"],
		urlInitial: "https://app.maple.dev/services",
		userId: "user_5",
		userEmail: "ops@northwind.io",
		groupName: "Northwind Logistics International",
		durationMs: 94_000,
		pageViews: 3,
		clickCount: 8,
		country: "IN",
	},
]

/** `buildRows`: the fixture placed relative to the lab's clock. */
export const labSessions = (nowMs: number): ReadonlyArray<SessionRow> => {
	const iso = (ms: number) =>
		Str.replace("Z", "")(Str.replace("T", " ")(DateTime.formatIso(DateTime.makeUnsafe(ms))))
	return Arr.map(FIXTURES, ({ minutesAgo, ...fixture }, index) => {
		const start = Num.subtract(nowMs, Num.multiply(minutesAgo, 60_000))
		return {
			...BASE,
			...fixture,
			sessionId: `${Num.sum(0x3d7f797c, Num.multiply(index, 0x1f3a1)).toString(16)}-lab`,
			startTime: iso(start),
			lastActivityAt: iso(Num.sum(start, fixture.durationMs ?? 0)),
		}
	})
}

const item = (name: string, count: number) => ({ name, count })

/** A day of the dogfood org's facets, dense enough to judge the rail. */
export const LAB_FACETS: ReplaysFacets = {
	tags: [
		item("bot", 282),
		item("bounce", 257),
		item("idle", 70),
		item("glance", 27),
		item("engaged", 93),
		item("signed_in", 41),
		item("new_visitor", 388),
	],
	pages: [
		item("/", 207),
		item("/sign-in", 108),
		item("/service-map", 37),
		item("/blog/react-to-foldkit/", 30),
		item("/alerts", 18),
		...Arr.makeBy(155, (i) => item(`/docs/page-${i}`, Num.subtract(17, Num.remainder(i, 17)))),
	],
	services: [item("maple-landing", 385), item("maple-web", 299), item("maple-ios", 45)],
	browsers: [
		item("Chrome", 412),
		item("Safari", 188),
		item("Firefox", 61),
		item("Edge", 22),
		item("Arc", 14),
		item("Opera", 6),
	],
	devices: [item("desktop", 541), item("mobile", 162), item("tablet", 26)],
	countries: [
		item("US", 301),
		item("DE", 122),
		item("FR", 64),
		item("GB", 51),
		item("CA", 33),
		item("JP", 12),
	],
	groups: [],
	errorCount: 9,
	totalSessions: 729,
	liveSessions: 0,
	durationBuckets: [],
	durationP50: 18_000,
	durationP95: 240_000,
}
