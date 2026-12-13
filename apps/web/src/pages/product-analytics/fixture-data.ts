// The product analytics pages' fixture data, shared by the parity baselines, the tests and the lab.
import { Number as Num, Array as Arr } from "effect"
import type { FunnelStep } from "@maple/query-model"
import type {
	AttributeKeyRow,
	Breakdowns,
	EventRow,
	FunnelGroupRow,
	FunnelRow,
	PageRow,
	PathsRow,
} from "./rows"

/** The fixture window: the week the lab and the baselines show. */
export const FIXTURE_WINDOW = { startTime: "2026-10-27 00:00:00", endTime: "2026-11-03 00:00:00" }

export const EVENTS: ReadonlyArray<EventRow> = [
	{ eventName: "$pageview", kind: "navigation", count: 38_412, sessions: 9_204, persons: 4_812 },
	{ eventName: "signup_started", kind: "custom", count: 1_488, sessions: 1_260, persons: 1_206 },
	{ eventName: "signup_completed", kind: "custom", count: 742, sessions: 742, persons: 742 },
	{ eventName: "query_run", kind: "custom", count: 6_210, sessions: 1_310, persons: 402 },
	{ eventName: "onboarding_connected", kind: "custom", count: 388, sessions: 388, persons: 388 },
	{ eventName: "dashboard_created", kind: "custom", count: 531, sessions: 470, persons: 311 },
	{ eventName: "alert_created", kind: "custom", count: 214, sessions: 201, persons: 162 },
	{ eventName: "Home", kind: "screen", count: 1_902, sessions: 640, persons: 188 },
	{ eventName: "plan_started", kind: "custom", count: 61, sessions: 61, persons: 61 },
]

export const PREVIOUS: ReadonlyArray<EventRow> = Arr.map(EVENTS, (row) => ({
	...row,
	count: Num.round(Num.multiply(row.count, 0.89), 0),
}))

const MINUTE = 60_000
const HOUR = Num.multiply(60, MINUTE)
const DAY = Num.multiply(24, HOUR)

// The leavers agree with PATHS below: nobody leaves by a route the paths chart does not draw.
export const FUNNEL: ReadonlyArray<FunnelRow> = [
	{ name: "signup_started", value: 1_206 },
	{
		name: "signup_completed",
		value: 742,
		p50Ms: Num.multiply(3, MINUTE),
		p90Ms: Num.multiply(24, MINUTE),
		sinceStartP50Ms: Num.multiply(3, MINUTE),
		sinceStartP90Ms: Num.multiply(24, MINUTE),
		leavers: [
			{ name: "docs_opened", count: 210 },
			{ name: "", count: 152 },
			{ name: "/pricing", count: 64 },
			{ name: "/", count: 38 },
		],
	},
	{
		name: "onboarding_connected",
		value: 388,
		p50Ms: Num.multiply(112, MINUTE),
		p90Ms: Num.multiply(26, HOUR),
		sinceStartP50Ms: Num.multiply(2, HOUR),
		sinceStartP90Ms: Num.multiply(27, HOUR),
		leavers: [
			{ name: "dashboard_viewed", count: 130 },
			{ name: "onboarding_viewed", count: 96 },
			{ name: "docs_opened", count: 70 },
			{ name: "", count: 27 },
		],
	},
	{
		name: "plan_started",
		value: 61,
		p50Ms: Num.sum(Num.multiply(2, DAY), Num.multiply(3, HOUR)),
		p90Ms: Num.multiply(6, DAY),
		sinceStartP50Ms: Num.sum(Num.multiply(2, DAY), Num.multiply(6, HOUR)),
		sinceStartP90Ms: Num.sum(Num.multiply(6, DAY), Num.multiply(8, HOUR)),
		leavers: [
			{ name: "dashboard_created", count: 140 },
			{ name: "alert_created", count: 58 },
			{ name: "", count: 52 },
		],
	},
]

/** The week before: a little less traffic, converting worse. */
export const PREVIOUS_FUNNEL: ReadonlyArray<FunnelRow> = [
	{ name: "signup_started", value: 1_104 },
	{ name: "signup_completed", value: 655 },
	{ name: "onboarding_connected", value: 318 },
	{ name: "plan_started", value: 47 },
]

const GROUPS: ReadonlyArray<readonly [group: string, counts: ReadonlyArray<number>]> = [
	["google", [412, 268, 131, 14]],
	["(none)", [388, 231, 124, 19]],
	["newsletter", [164, 121, 82, 21]],
	["twitter", [142, 71, 29, 3]],
	["producthunt", [64, 33, 14, 3]],
	["linkedin", [36, 18, 8, 1]],
]

export const FUNNEL_BY_SOURCE: ReadonlyArray<FunnelGroupRow> = Arr.flatMap(GROUPS, ([group, counts]) =>
	Arr.map(FUNNEL, (row, index) => ({ name: row.name, value: counts[index] ?? 0, group })),
)

/** The same funnel split by the users' current `plan` property. Each step adds up to FUNNEL's. */
export const FUNNEL_BY_PLAN: ReadonlyArray<FunnelGroupRow> = Arr.flatMap(
	[
		["free", [702, 401, 99, 4]],
		["pro", [318, 241, 214, 43]],
		["team", [96, 81, 70, 14]],
		["(none)", [90, 19, 5, 0]],
	] as const,
	([group, counts]) =>
		Arr.map(FUNNEL, (row, index) => ({ name: row.name, value: counts[index] ?? 0, group })),
)

export const ATTRIBUTE_KEYS: ReadonlyArray<AttributeKeyRow> = [
	{ attributeKey: "plan", usageCount: 742 },
	{ attributeKey: "method", usageCount: 742 },
	{ attributeKey: "source", usageCount: 388 },
]

export const USER_PROPERTY_KEYS: ReadonlyArray<AttributeKeyRow> = [
	{ attributeKey: "plan", usageCount: 1204 },
	{ attributeKey: "role", usageCount: 1190 },
]

export const GROUP_PROPERTY_KEYS: ReadonlyArray<AttributeKeyRow> = [
	{ attributeKey: "tier", usageCount: 318 },
	{ attributeKey: "industry", usageCount: 140 },
]

export const PATHS: ReadonlyArray<PathsRow> = [
	{ hop: 1, fromNode: "signup_completed", toNode: "onboarding_viewed", count: 410 },
	{ hop: 1, fromNode: "signup_completed", toNode: "dashboard_viewed", count: 160 },
	{ hop: 1, fromNode: "signup_completed", toNode: "docs_opened", count: 92 },
	{ hop: 1, fromNode: "signup_completed", toNode: "$other", count: 50 },
	{ hop: 1, fromNode: "signup_completed", toNode: "", count: 30 },
	{ hop: 2, fromNode: "onboarding_viewed", toNode: "onboarding_connected", count: 290 },
	{ hop: 2, fromNode: "onboarding_viewed", toNode: "query_run", count: 60 },
	{ hop: 2, fromNode: "onboarding_viewed", toNode: "", count: 60 },
	{ hop: 2, fromNode: "dashboard_viewed", toNode: "query_run", count: 90 },
	{ hop: 2, fromNode: "dashboard_viewed", toNode: "/pricing", count: 40 },
	{ hop: 2, fromNode: "dashboard_viewed", toNode: "", count: 30 },
	{ hop: 2, fromNode: "docs_opened", toNode: "/pricing", count: 34 },
	{ hop: 2, fromNode: "docs_opened", toNode: "", count: 58 },
	{ hop: 2, fromNode: "$other", toNode: "$other", count: 50 },
	{ hop: 3, fromNode: "onboarding_connected", toNode: "dashboard_created", count: 170 },
	{ hop: 3, fromNode: "onboarding_connected", toNode: "alert_created", count: 64 },
	{ hop: 3, fromNode: "onboarding_connected", toNode: "", count: 56 },
	{ hop: 3, fromNode: "query_run", toNode: "dashboard_created", count: 40 },
	{ hop: 3, fromNode: "query_run", toNode: "query_run", count: 84 },
	{ hop: 3, fromNode: "query_run", toNode: "", count: 26 },
	{ hop: 3, fromNode: "/pricing", toNode: "alert_created", count: 32 },
	{ hop: 3, fromNode: "/pricing", toNode: "", count: 42 },
	{ hop: 3, fromNode: "$other", toNode: "", count: 50 },
]

export const BREAKDOWNS: Breakdowns = {
	referrerHosts: [
		{ name: "google.com", count: 3_200 },
		{ name: "github.com", count: 1_900 },
		{ name: "news.ycombinator.com", count: 804 },
	],
	countries: [
		{ name: "US", count: 6_100 },
		{ name: "DE", count: 2_400 },
		{ name: "GB", count: 1_300 },
	],
	deviceTypes: [
		{ name: "desktop", count: 15_000 },
		{ name: "mobile", count: 3_200 },
	],
	browsers: [
		{ name: "Chrome", count: 12_000 },
		{ name: "Safari", count: 4_100 },
	],
	operatingSystems: [{ name: "Mac OS", count: 9_000 }],
	languages: [{ name: "en-US", count: 11_000 }],
	utmSources: [],
	utmMediums: [],
	utmCampaigns: [],
	entryPaths: [
		{ name: "/", count: 8_100 },
		{ name: "/pricing", count: 2_300 },
		{ name: "/onboarding", count: 744 },
	],
	exitPaths: [],
	hosts: [
		{ name: "app.maple.dev", count: 12_400 },
		{ name: "maple.dev", count: 8_900 },
	],
}

/** A paid plan starts days after signup, so the fixture funnel runs with the 7-day window. */
export const WITHIN_SECONDS = Num.multiply(Num.multiply(7, 24), 3600)

export const SIGNUP_TO_PAID: ReadonlyArray<FunnelStep> = Arr.map(FUNNEL, (row) => ({
	kind: "event",
	eventName: row.name,
}))

/** The pages viewed in the window, for a page step's suggestions. */
export const PAGES: ReadonlyArray<PageRow> = Arr.map(BREAKDOWNS.entryPaths, (row) => ({
	pagePath: row.name,
	pageViews: row.count,
}))
