// Fixtures for query builders that never pass through the pipe registry or the
// QuerySpec lowering — the ~125 exports reached only via direct
// `warehouse.compiledQuery` call sites in apps/api. Without a fixture here a
// builder never meets the ClickHouse analyzer until production.
//
// Each fixture calls the REAL exported builder with parameters shaped like its
// production call site (file:line noted per fixture), so the catalog sweeps the
// SQL the app actually emits. `benchmark/catalog.test.ts`'s "covers or exempts every
// exported builder" test enforces that every module export is either fixtured here or
// explicitly exempted there — adding a builder without either breaks the build.
//
// Only builders swept through a pipe, or composed into a fixtured builder, are
// exempt; every other builder has a fixture, so its tenant scope is checked.

import type { CompiledQuery } from "@maple-dev/effect-orm/clickhouse"
import * as CH from "../ch"
import { baselineWarehouseCapabilities } from "../capabilities"
import type { QueryDefinition } from "../registry/query-definition"
import * as Queries from "../registry/queries"
import {
	HostDetailSummaryRequest,
	ListHostsRequest,
	ListPodsRequest,
	ListWorkloadsRequest,
	MetricDistributionRequest,
	MetricExemplarsRequest,
	PodDetailSummaryRequest,
	ServiceHealthBaselineRequest,
	ServiceHealthSnapshotRequest,
	ServiceOperationsRequest,
	ServicePlatformsRequest,
	ServiceRuntimesRequest,
	ServiceUsageRequest,
	ServiceWorkloadsRequest,
	WorkloadDetailSummaryRequest,
} from "@maple/domain/http/query-engine"
import { utcSecondsParam } from "../ch/tables"
import { Number as Num, Array as Arr, DateTime, Effect, Result, Schema } from "effect"
import type { QueryBuilderError } from "@maple-dev/effect-orm/clickhouse"
import {
	type BuilderFixture,
	FIXTURE_END_TIME as END_TIME,
	FIXTURE_ORG_ID as ORG_ID,
	FIXTURE_START_TIME as START_TIME,
	FIXTURE_WINDOW as window,
} from "./fixture"

/**
 * Run a compile that is now Effect-returning, throwing on failure.
 *
 * The catalog wants a throw: a fixture that will not compile must fail its test
 * loudly rather than becoming an entry the sweep silently skips. Compilation is
 * synchronous and effect-free, so `runSync` is exact here.
 */
const runCompile = <A>(compiled: Effect.Effect<A, QueryBuilderError>): A => Effect.runSync(compiled)

/** The same window for builders whose bounds are `DateTime.Utc`. */
const START_UTC = DateTime.makeUnsafe("2026-01-01T10:30:00Z")
const END_UTC = DateTime.makeUnsafe("2026-01-03T14:15:00Z")
const PROMQL_START_MS = DateTime.toEpochMillis(START_UTC)
const PROMQL_END_MS = DateTime.toEpochMillis(END_UTC)
const PROMQL_RANGE_PARAMS = { orgId: ORG_ID, startMs: PROMQL_START_MS, endMs: PROMQL_END_MS }
const PROMQL_SELECTOR_PARAMS = {
	...PROMQL_RANGE_PARAMS,
	originMs: PROMQL_START_MS,
	timeOriginMs: PROMQL_START_MS,
}

// User analytics fixtures: a quarter of days ending on the fixture window's last day; lifecycle and
// retention look back the year the table keeps, to tell a first day.
const USER_ANALYTICS_SCOPE = { namespaces: [], services: [] } as const
const USER_ANALYTICS_SERVICE_SCOPE = {
	namespaces: ["storefront"],
	services: ["storefront-web"],
	eventServices: ["storefront-web"],
} as const
const FIXTURE_END_DAY = Math.floor(Num.divideUnsafe(DateTime.toEpochMillis(END_UTC), 86_400_000))
const USER_ANALYTICS_DAYS = { startDay: Num.subtract(FIXTURE_END_DAY, 90), endDay: FIXTURE_END_DAY }
const USER_ANALYTICS_HISTORY = { ...USER_ANALYTICS_DAYS, historyDay: Num.subtract(FIXTURE_END_DAY, 366) }
const USER_ANALYTICS_PARAMS = { orgId: ORG_ID }
const SESSION_ID = "sess_0af7651916cd43dd"
const TRACE_ID = "0af7651916cd43dd8448eb211c80319c"
const REFERENCE_TRACE_ID = "4bf92f3577b34da6a3ce929d0e0e4736"
const PROBE = {
	service: "checkout",
	environment: "production",
	target: "checkout.charge",
	parameter: "provider",
	span_name: "payments.charge",
	root_operation: "POST /checkout",
	revision: 1,
	start: DateTime.toEpochMillis(START_UTC),
	end: DateTime.toEpochMillis(DateTime.add(START_UTC, { minutes: 1 })),
}
const SPAN_ID = "b7ad6b7169203331"
const FINGERPRINT = "11640393269246331608"

const USERS_SCOPE = {
	namespaces: [],
	services: [],
	serviceNamespaces: [
		["storefront-web", "storefront"],
		["maple-ai", "platform"],
	],
	mcpServices: ["maple-ai"],
} as const
const USERS_NAMESPACE_SCOPE = { ...USERS_SCOPE, namespaces: ["storefront"], services: ["storefront-web"] }

// Web analytics fixtures used by the v1 route registry.
//
// Two fixtures per page-view builder: unfiltered, and with a
// session_replays-only filter set. The second is the one that matters — it
// forces the `SessionId IN (SELECT …)` semi-join branch, which is a whole
// second SQL shape that no unfiltered fixture reaches.
//
// Every one is emitted TWICE, once per page-view source. `useProductEvents` is a
// routing predicate, and `routeCoverage()` in benchmark/catalog.ts requires a
// predicate to be exercised both ways — but the stronger reason is that the two
// paths are required to return identical numbers, so both SQL shapes belong in
// the catalog side by side. Generated rather than written out so a
// fixture cannot exist for one source and not the other.
const WEB_ANALYTICS_ALL_FILTERS = {
	host: "maple.dev",
	pagePath: "/pricing",
	referrerHost: "t.co",
	country: "DE",
	deviceType: "desktop",
	browserName: "Chrome",
	osName: "macOS",
	language: "en-US",
	utmSource: "twitter",
	utmMedium: "social",
	utmCampaign: "launch",
	visitorType: "new",
	eventName: "signup_started",
} as const

const webAnalyticsVariants = (
	name: string,
	label: string,
	compile: (useProductEvents: boolean) => CompiledQuery<unknown>,
	module = "web-analytics",
): ReadonlyArray<BuilderFixture> => [
	{ module, name, label, compile: () => compile(false) },
	{ module, name, label: `${label}-rollup`, compile: () => compile(true) },
]

const webAnalyticsFixtures: ReadonlyArray<BuilderFixture> = [
	...webAnalyticsVariants("webAnalyticsSummaryQuery", "default", (useProductEvents) =>
		CH.compileUnsafe(CH.webAnalyticsSummaryQuery({ useProductEvents }), window),
	),
	...webAnalyticsVariants("webAnalyticsSummaryQuery", "filtered", (useProductEvents) =>
		CH.compileUnsafe(
			CH.webAnalyticsSummaryQuery({ ...WEB_ANALYTICS_ALL_FILTERS, useProductEvents }),
			window,
		),
	),
	...webAnalyticsVariants("webAnalyticsLiveQuery", "default", (useProductEvents) =>
		CH.compileUnsafe(CH.webAnalyticsLiveQuery({ useProductEvents }), window),
	),
	...webAnalyticsVariants("webAnalyticsLiveQuery", "filtered", (useProductEvents) =>
		CH.compileUnsafe(
			CH.webAnalyticsLiveQuery({ ...WEB_ANALYTICS_ALL_FILTERS, useProductEvents }),
			window,
		),
	),
	...webAnalyticsVariants("webAnalyticsTimeseriesQuery", "default", (useProductEvents) =>
		CH.compileUnsafe(CH.webAnalyticsTimeseriesQuery({ bucketSeconds: 3600, useProductEvents }), window),
	),
	...webAnalyticsVariants("webAnalyticsPageviewsTimeseriesQuery", "default", (useProductEvents) =>
		CH.compileUnsafe(
			CH.webAnalyticsPageviewsTimeseriesQuery({ bucketSeconds: 3600, useProductEvents }),
			window,
		),
	),
	// Forces the semi-join: `referrerHost` is a session_replays-only dimension,
	// so the page-view source has to narrow through a subquery to honour it.
	...webAnalyticsVariants("webAnalyticsPageviewsTimeseriesQuery", "semi-joined", (useProductEvents) =>
		CH.compileUnsafe(
			CH.webAnalyticsPageviewsTimeseriesQuery({
				bucketSeconds: 3600,
				referrerHost: "t.co",
				visitorType: "returning",
				useProductEvents,
			}),
			window,
		),
	),
	...webAnalyticsVariants("webAnalyticsPagesQuery", "default", (useProductEvents) =>
		CH.compileUnsafe(CH.webAnalyticsPagesQuery({ limit: 100, useProductEvents }), window),
	),
	// host/pagePath filter directly off the page-view source — deliberately NOT
	// through the semi-join, so the 82% of sessions with no analytics block still count.
	...webAnalyticsVariants("webAnalyticsPagesQuery", "url-filtered", (useProductEvents) =>
		CH.compileUnsafe(
			CH.webAnalyticsPagesQuery({ limit: 100, host: "maple.dev", useProductEvents }),
			window,
		),
	),
	...webAnalyticsVariants("webAnalyticsPagesQuery", "semi-joined", (useProductEvents) =>
		CH.compileUnsafe(CH.webAnalyticsPagesQuery({ limit: 100, country: "DE", useProductEvents }), window),
	),
	...webAnalyticsVariants("webAnalyticsPagesQuery", "event-filtered", (useProductEvents) =>
		CH.compileUnsafe(
			CH.webAnalyticsPagesQuery({ limit: 100, eventName: "signup_started", useProductEvents }),
			window,
		),
	),
	...webAnalyticsVariants("webAnalyticsEventsQuery", "default", (useProductEvents) =>
		CH.compileUnsafe(CH.webAnalyticsEventsQuery({ limit: 100, useProductEvents }), window),
	),
	...webAnalyticsVariants("webAnalyticsEventsQuery", "url-filtered", (useProductEvents) =>
		CH.compileUnsafe(
			CH.webAnalyticsEventsQuery({ limit: 100, host: "maple.dev", useProductEvents }),
			window,
		),
	),
	// `eventName` alongside a replays dimension: the replays semi-join must appear
	// and the event's own filter must NOT — this is the breakdown it is picked from.
	...webAnalyticsVariants("webAnalyticsEventsQuery", "semi-joined", (useProductEvents) =>
		CH.compileUnsafe(
			CH.webAnalyticsEventsQuery({
				limit: 100,
				country: "DE",
				eventName: "signup_started",
				useProductEvents,
			}),
			window,
		),
	),
	...webAnalyticsVariants("webAnalyticsBreakdownsQuery", "default", (useProductEvents) =>
		CH.compileUnsafe(CH.webAnalyticsBreakdownsQuery({ useProductEvents }), window),
	),
	// Every dimension selected at once: each branch must exclude its own filter,
	// so this is the fixture that would catch a branch that forgot to. On the
	// rollup variant it is also the one that shows the navigation semi-join being
	// inlined into all twelve branches — the shape the rollup exists to make cheap.
	...webAnalyticsVariants("webAnalyticsBreakdownsQuery", "all-dimensions-filtered", (useProductEvents) =>
		CH.compileUnsafe(
			CH.webAnalyticsBreakdownsQuery({ ...WEB_ANALYTICS_ALL_FILTERS, useProductEvents }),
			window,
		),
	),
]

const webAnalyticsAiFixtures: ReadonlyArray<BuilderFixture> = [
	...webAnalyticsVariants(
		"webAnalyticsAiReferralsQuery",
		"default",
		(useProductEvents) =>
			CH.compileUnsafe(
				CH.webAnalyticsAiReferralsQuery({ bucketSeconds: 3600, useProductEvents }),
				window,
			),
		"web-analytics-ai",
	),
	// A page filter reaches session_replays through the navigation semi-join.
	...webAnalyticsVariants(
		"webAnalyticsAiReferralsQuery",
		"filtered",
		(useProductEvents) =>
			CH.compileUnsafe(
				CH.webAnalyticsAiReferralsQuery({
					...WEB_ANALYTICS_ALL_FILTERS,
					bucketSeconds: 3600,
					useProductEvents,
				}),
				window,
			),
		"web-analytics-ai",
	),
	{
		module: "web-analytics-ai",
		name: "webAnalyticsAiCrawlersQuery",
		label: "default",
		compile: () => CH.compileUnsafe(CH.webAnalyticsAiCrawlersQuery({}), window),
	},
	{
		module: "web-analytics-ai",
		name: "webAnalyticsAiCrawlerFormatsQuery",
		label: "url-filtered",
		compile: () =>
			CH.compileUnsafe(
				CH.webAnalyticsAiCrawlerFormatsQuery({ host: "maple.dev", pagePath: "/pricing" }),
				window,
			),
	},
	{
		module: "web-analytics-ai",
		name: "webAnalyticsAiCrawledPagesQuery",
		label: "default",
		compile: () => CH.compileUnsafe(CH.webAnalyticsAiCrawledPagesQuery({ limit: 50 }), window),
	},
]

const securityTelemetryFixtures: ReadonlyArray<BuilderFixture> = [
	{
		module: "security-telemetry",
		name: "scannerSignaturesQuery",
		label: "default",
		compile: () => CH.compileUnsafe(CH.scannerSignaturesQuery(), window),
	},
	{
		module: "security-telemetry",
		name: "scannerExposedQuery",
		label: "default",
		compile: () => CH.compileUnsafe(CH.scannerExposedQuery(), window),
	},
	{
		module: "security-telemetry",
		name: "scannerSourcesQuery",
		label: "default",
		compile: () => CH.compileUnsafe(CH.scannerSourcesQuery(), window),
	},
	{
		module: "security-telemetry",
		name: "scannerTimelineQuery",
		label: "default",
		compile: () => CH.compileUnsafe(CH.scannerTimelineQuery({ bucketSeconds: 3600 }), window),
	},
	{
		module: "security-telemetry",
		name: "runtimeVersionsQuery",
		label: "default",
		compile: () => CH.compileUnsafe(CH.runtimeVersionsQuery(), window),
	},
	{
		module: "security-telemetry",
		name: "serviceProcessRuntimesQuery",
		label: "default",
		compile: () => CH.compileUnsafe(CH.serviceProcessRuntimesQuery(), { ...window, serviceName: "api" }),
	},
]

// Security hub's Cloud tab: services carrying a finding's resource id (apps/api cloud-security.http.ts).
const cloudResourceFixtures: ReadonlyArray<BuilderFixture> = [
	{
		module: "cloud-resources",
		name: "cloudResourceServicesQuery",
		label: "default",
		compile: () =>
			CH.compileUnsafe(
				CH.cloudResourceServicesQuery({
					candidates: [
						{ key: "host.id", value: "i-0abc123", scope: null },
						{
							key: "faas.name",
							value: "checkout-fn",
							scope: { accountId: "111111111111", region: "us-east-1" },
						},
						{
							key: "cloud.resource_id",
							value: "arn:aws:lambda:us-east-1:123456789012:function:checkout-fn",
							scope: null,
						},
					],
				}),
				window,
			),
	},
]

// `/users` reads (user-activity.ts): the rollup scoped to a user and namespaces, and the raw
// trace/log reads narrowed to the services its slices name.
const USER_SCOPE = { userId: "user_catalog", namespaces: ["storefront"] }
const userActivityFixture = (name: string, compile: () => CompiledQuery<unknown>): BuilderFixture => ({
	module: "user-activity",
	name,
	label: "default",
	compile,
})
const userActivityFixtures: ReadonlyArray<BuilderFixture> = [
	userActivityFixture("userActivitySlicesQuery", () =>
		CH.compileUnsafe(CH.userActivitySlicesQuery(USER_SCOPE), window),
	),
	userActivityFixture("userActivitySummaryQuery", () =>
		CH.compileUnsafe(CH.userActivitySummaryQuery(USER_SCOPE), window),
	),
	userActivityFixture("userActivityDaysQuery", () =>
		CH.compileUnsafe(CH.userActivityDaysQuery(USER_SCOPE), window),
	),
	userActivityFixture("userActivityServicesQuery", () =>
		CH.compileUnsafe(CH.userActivityServicesQuery(USER_SCOPE), window),
	),
	userActivityFixture("userActivityIdentityQuery", () =>
		CH.compileUnsafe(CH.userActivityIdentityQuery(USER_SCOPE), window),
	),
	userActivityFixture("userActivityTotalsQuery", () =>
		CH.compileUnsafe(CH.userActivityTotalsQuery({ userIds: ["user_a", "user_b"] }), window),
	),
	userActivityFixture("userTracesQuery", () =>
		CH.compileUnsafe(CH.userTracesQuery({ ...USER_SCOPE, serviceNames: ["api"] }), window),
	),
	{
		...userActivityFixture("userTracesQuery", () =>
			CH.compileUnsafe(
				CH.userTracesQuery({ ...USER_SCOPE, serviceNames: ["api"], notableSlowerThanMs: 2000 }),
				window,
			),
		),
		label: "notable",
	},
	userActivityFixture("userOperationsQuery", () =>
		CH.compileUnsafe(CH.userOperationsQuery({ ...USER_SCOPE, serviceNames: ["api"] }), window),
	),
	userActivityFixture("userLogsQuery", () =>
		CH.compileUnsafe(CH.userLogsQuery({ ...USER_SCOPE, serviceNames: ["api"] }), window),
	),
	userActivityFixture("userIssuesQuery", () => CH.compileUnsafe(CH.userIssuesQuery(USER_SCOPE), window)),
	userActivityFixture("userIssueTotalsQuery", () =>
		CH.compileUnsafe(CH.userIssueTotalsQuery(USER_SCOPE), window),
	),
	userActivityFixture("issueAffectedUsersQuery", () =>
		CH.compileUnsafe(CH.issueAffectedUsersQuery({ fingerprintHashes: ["1234567890"] }), window),
	),
	userActivityFixture("issueAffectedUserCountQuery", () =>
		CH.compileUnsafe(CH.issueAffectedUserCountQuery({ fingerprintHashes: ["1234567890"] }), window),
	),
]

// Product-event funnel fixtures. The funnel SQL has four independent axes —
// person-key resolution (with or without the identity_links join), a session
// step 1 (UNION ALL of a session_replays branch), the population filter
// semi-join, and a breakdown dimension (event column vs session_replays join) —
// and each is a distinct SQL shape the analyzer has to see.
const FUNNEL_STEPS: ReadonlyArray<CH.FunnelStep> = [
	{ kind: "page", pagePath: "/pricing", host: "maple.dev" },
	{ kind: "event", eventName: "signup_completed" },
	{ kind: "event", eventName: "plan_started", attributeEquals: { plan: "startup" } },
]
const REFERRAL_STEPS: ReadonlyArray<CH.FunnelStep> = [
	{ kind: "session", dimension: "referrerHost", value: "news.ycombinator.com" },
	...FUNNEL_STEPS,
]

const productEventsFixtures: ReadonlyArray<BuilderFixture> = [
	{
		module: "product-events",
		name: "productEventsFunnelQuery",
		label: "person",
		compile: () =>
			CH.compileUnsafe(
				Result.getOrThrow(
					CH.productEventsFunnelQuery({
						steps: FUNNEL_STEPS,
						keyBy: "person",
						windowSeconds: Num.multiply(7, 86_400),
					}),
				),
				window,
			),
	},
	{
		module: "product-events",
		name: "productEventsFunnelQuery",
		label: "session-step-filtered",
		compile: () =>
			CH.compileUnsafe(
				Result.getOrThrow(
					CH.productEventsFunnelQuery({
						steps: REFERRAL_STEPS,
						keyBy: "person",
						windowSeconds: Num.multiply(7, 86_400),
						filters: WEB_ANALYTICS_ALL_FILTERS,
					}),
				),
				window,
			),
	},
	{
		module: "product-events",
		name: "productEventsFunnelQuery",
		label: "visitor-session-step",
		compile: () =>
			CH.compileUnsafe(
				Result.getOrThrow(
					CH.productEventsFunnelQuery({
						steps: REFERRAL_STEPS,
						keyBy: "visitor",
						windowSeconds: 3_600,
					}),
				),
				window,
			),
	},
	{
		module: "product-events",
		name: "productEventsFunnelQuery",
		label: "session-key",
		compile: () =>
			CH.compileUnsafe(
				Result.getOrThrow(
					CH.productEventsFunnelQuery({
						steps: FUNNEL_STEPS,
						keyBy: "session",
						windowSeconds: 1_800,
					}),
				),
				window,
			),
	},
	{
		module: "product-events",
		name: "productEventsFunnelBreakdownQuery",
		label: "session-dimension",
		compile: () =>
			CH.compileUnsafe(
				Result.getOrThrow(
					CH.productEventsFunnelBreakdownQuery({
						steps: FUNNEL_STEPS,
						keyBy: "person",
						windowSeconds: Num.multiply(7, 86_400),
						breakdownBy: "utmSource",
						limit: 10,
					}),
				),
				window,
			),
	},
	{
		module: "product-events",
		name: "productEventsFunnelBreakdownQuery",
		label: "user-property-filtered",
		compile: () =>
			CH.compileUnsafe(
				Result.getOrThrow(
					CH.productEventsFunnelBreakdownQuery({
						steps: FUNNEL_STEPS,
						keyBy: "person",
						windowSeconds: Num.multiply(7, 86_400),
						breakdownBy: "user:plan",
						userPropertyFilters: [{ key: "role", value: "admin", mode: "equals" }],
						groupPropertyFilters: [{ key: "tier", value: "gold", mode: "equals", negated: true }],
						limit: 10,
					}),
				),
				window,
			),
	},
	{
		module: "product-events",
		name: "productEventsFunnelBreakdownQuery",
		label: "attribute-session-step",
		compile: () =>
			CH.compileUnsafe(
				Result.getOrThrow(
					CH.productEventsFunnelBreakdownQuery({
						steps: REFERRAL_STEPS,
						keyBy: "user",
						windowSeconds: Num.multiply(7, 86_400),
						breakdownBy: "attribute:plan",
						limit: 5,
					}),
				),
				window,
			),
	},
	{
		module: "product-events",
		name: "productEventsFunnelQuery",
		label: "group-key",
		compile: () =>
			CH.compileUnsafe(
				Result.getOrThrow(
					CH.productEventsFunnelQuery({
						steps: FUNNEL_STEPS,
						keyBy: "group",
						windowSeconds: Num.multiply(7, 86_400),
					}),
				),
				window,
			),
	},
	{
		module: "product-events",
		name: "productEventsFunnelCoverageQuery",
		label: "steps",
		compile: () =>
			CH.compileUnsafe(
				Result.getOrThrow(
					CH.productEventsFunnelCoverageQuery({
						steps: REFERRAL_STEPS,
						keyBy: "person",
						windowSeconds: Num.multiply(7, 86_400),
					}),
				),
				window,
			),
	},
	{
		module: "product-events-cohort",
		name: "productEventsCohortQuery",
		label: "did-and-never",
		compile: () =>
			CH.compileUnsafe(
				Result.getOrThrow(
					CH.productEventsCohortQuery({
						did: { kind: "event", eventName: "signup_completed" },
						didNot: {
							kind: "event",
							eventName: "plan_started",
							attributeEquals: { plan: "pro" },
						},
						didNotScope: "ever",
						keyBy: "person",
						limit: 50,
					}),
				),
				window,
			),
	},
	{
		module: "product-events-cohort",
		name: "productEventsCohortQuery",
		label: "did-in-window-group",
		compile: () =>
			CH.compileUnsafe(
				Result.getOrThrow(
					CH.productEventsCohortQuery({
						did: { kind: "page", pagePath: "/settings/*" },
						didNotScope: "window",
						keyBy: "group",
						limit: 25,
					}),
				),
				window,
			),
	},
	{
		module: "product-events-retention",
		name: "productEventsRetentionQuery",
		label: "weekly-first-ever-person",
		compile: () =>
			CH.compileUnsafe(
				Result.getOrThrow(
					CH.productEventsRetentionQuery({
						startEvent: { kind: "event", eventName: "signup_completed" },
						keyBy: "person",
						interval: "week",
						periods: 8,
						firstEver: true,
					}),
				),
				{ ...window, returnEndTime: window.endTime },
			),
	},
	{
		module: "product-events-retention",
		name: "productEventsRetentionQuery",
		label: "daily-in-window-group",
		compile: () =>
			CH.compileUnsafe(
				Result.getOrThrow(
					CH.productEventsRetentionQuery({
						startEvent: { kind: "page", pagePath: "/pricing" },
						returnEvent: {
							kind: "event",
							eventName: "plan_started",
							attributeEquals: { plan: "pro" },
						},
						keyBy: "group",
						interval: "day",
						periods: 14,
						firstEver: false,
						filters: { country: "DE" },
					}),
				),
				{ ...window, returnEndTime: window.endTime },
			),
	},
	// Drop-off details and paths share the funnel's person-key axis; one fixture
	// per builder plus the direction / include / exclude shapes of the paths one.
	{
		module: "product-events",
		name: "productEventsFunnelTimingQuery",
		label: "person",
		compile: () =>
			CH.compileUnsafe(
				Result.getOrThrow(
					CH.productEventsFunnelTimingQuery({
						steps: FUNNEL_STEPS,
						keyBy: "person",
						windowSeconds: Num.multiply(7, 86_400),
					}),
				),
				window,
			),
	},
	{
		module: "product-events",
		name: "productEventsFunnelLeaversQuery",
		label: "visitor-filtered",
		compile: () =>
			CH.compileUnsafe(
				Result.getOrThrow(
					CH.productEventsFunnelLeaversQuery({
						steps: FUNNEL_STEPS,
						keyBy: "visitor",
						windowSeconds: Num.multiply(7, 86_400),
						filters: WEB_ANALYTICS_ALL_FILTERS,
					}),
				),
				window,
			),
	},
	{
		module: "product-events-paths",
		name: "productEventsPathsQuery",
		label: "after-person",
		compile: () =>
			CH.compileUnsafe(
				Result.getOrThrow(
					CH.productEventsPathsQuery({
						anchor: { kind: "event", eventName: "signup_completed" },
						direction: "after",
						depth: 3,
						branches: 4,
						keyBy: "person",
						windowSeconds: 86_400,
						exclude: ["heartbeat", "/"],
					}),
				),
				window,
			),
	},
	{
		module: "product-events-paths",
		name: "productEventsPathsQuery",
		label: "before-session-pages-filtered",
		compile: () =>
			CH.compileUnsafe(
				Result.getOrThrow(
					CH.productEventsPathsQuery({
						anchor: { kind: "page", pagePath: "/pricing", host: "maple.dev" },
						direction: "before",
						depth: 2,
						branches: 3,
						keyBy: "session",
						windowSeconds: 3_600,
						include: "pages",
						filters: WEB_ANALYTICS_ALL_FILTERS,
					}),
				),
				window,
			),
	},
	{
		module: "product-events",
		name: "productEventNamesQuery",
		label: "default",
		compile: () => CH.compileUnsafe(CH.productEventNamesQuery({ limit: 100 }), window),
	},
	{
		module: "product-events",
		name: "productEventNamesQuery",
		label: "filtered",
		compile: () =>
			CH.compileUnsafe(
				CH.productEventNamesQuery({ filters: WEB_ANALYTICS_ALL_FILTERS, limit: 100 }),
				window,
			),
	},
	// The two directions of the trace ↔ product-event link. Both are
	// single-predicate lookups on `TraceId`, so what the sweep is watching for is
	// that neither grows a `Map` read or loses its `OrgId`/time bounds.
	{
		module: "product-events",
		name: "productEventsForTraceQuery",
		label: "default",
		compile: () =>
			CH.compileUnsafe(CH.productEventsForTraceQuery({ limit: 50 }), {
				...window,
				traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
			}),
	},
	{
		module: "product-events",
		name: "productEventTraceSamplesQuery",
		label: "default",
		compile: () =>
			CH.compileUnsafe(CH.productEventTraceSamplesQuery({ limit: 20 }), {
				...window,
				eventName: "checkout_completed",
			}),
	},
]

// The query-builder source over the same table. Every shape once, plus the
// session semi-join and attribute group-by variants — each a distinct SQL shape.
const productEventsExploreFixtures: ReadonlyArray<BuilderFixture> = [
	{
		module: "product-events-explore",
		name: "productEventsTimeseriesQuery",
		label: "count",
		compile: () =>
			CH.compileUnsafe(CH.productEventsTimeseriesQuery({ metric: "count", bucketSeconds: 3600 }), {
				...window,
				bucketSeconds: 3600,
			}),
	},
	{
		module: "product-events-explore",
		name: "productEventsTimeseriesQuery",
		label: "persons-grouped-filtered",
		compile: () =>
			CH.compileUnsafe(
				CH.productEventsTimeseriesQuery({
					metric: "persons",
					groupBy: ["event_name", "attribute"],
					groupByAttributeKey: "plan",
					eventNames: ["signup_completed"],
					attributeFilters: [{ key: "plan", value: "startup", mode: "equals" }],
					country: "DE",
					seriesLimit: 5,
					bucketSeconds: 3600,
				}),
				{ ...window, bucketSeconds: 3600 },
			),
	},
	{
		module: "product-events-explore",
		name: "productEventsBreakdownQuery",
		label: "users-by-user-property",
		compile: () =>
			CH.compileUnsafe(
				CH.productEventsBreakdownQuery({
					metric: "users",
					groupBy: "user_property",
					groupByUserPropertyKey: "plan",
					eventNames: ["signup_completed"],
					groupPropertyFilters: [{ key: "tier", value: "gold", mode: "equals" }],
				}),
				window,
			),
	},
	{
		module: "product-events-explore",
		name: "productEventsBreakdownQuery",
		label: "sessions-by-page",
		compile: () =>
			CH.compileUnsafe(
				CH.productEventsBreakdownQuery({
					metric: "sessions",
					groupBy: "page_path",
					hosts: ["maple.dev"],
				}),
				window,
			),
	},
	{
		module: "product-events-explore",
		name: "productEventsBreakdownQuery",
		label: "visitors-by-session-dimension",
		compile: () =>
			CH.compileUnsafe(
				CH.productEventsBreakdownQuery({
					metric: "visitors",
					groupBy: "utm_source",
					hosts: ["maple.dev"],
				}),
				window,
			),
	},
	{
		module: "product-events-explore",
		name: "productEventsTimeseriesQuery",
		label: "numeric-sum-by-country",
		compile: () =>
			CH.compileUnsafe(
				CH.productEventsTimeseriesQuery({
					metric: "sum",
					valueAttributeKey: "amount",
					groupBy: ["country", "event_name"],
					eventNames: ["plan_started"],
					bucketSeconds: 3600,
				}),
				{ ...window, bucketSeconds: 3600 },
			),
	},
	{
		module: "product-events-explore",
		name: "productEventsListQuery",
		label: "default",
		compile: () => CH.compileUnsafe(CH.productEventsListQuery({ limit: 50, kinds: ["custom"] }), window),
	},
	{
		module: "product-events-explore",
		name: "productEventAttributeKeysQuery",
		label: "default",
		compile: () => CH.compileUnsafe(CH.productEventAttributeKeysQuery({ limit: 200 }), window),
	},
	{
		module: "product-events-explore",
		name: "productEventAttributeValuesQuery",
		label: "default",
		compile: () =>
			CH.compileUnsafe(
				CH.productEventAttributeValuesQuery({ attributeKey: "plan", limit: 50 }),
				window,
			),
	},
]

const RULE_ID = "rule_0af7651916cd43dd"
const alertWindow = { orgId: ORG_ID, ruleId: RULE_ID, since: START_UTC, until: END_UTC }

// Alerting correctness (alert checks, anomaly detection, liveness).
const alertingFixtures: ReadonlyArray<BuilderFixture> = [
	{
		// backend AlertReadModelsService, first page of a rule's check history.
		module: "alert-checks",
		name: "listRuleChecksQuery",
		label: "firstPage",
		compile: () =>
			CH.compileUnsafe(CH.listRuleChecksQuery({ limit: 50, since: START_UTC }), {
				orgId: ORG_ID,
				ruleId: RULE_ID,
				since: START_UTC,
			}),
	},
	{
		// Same call site with every optional filter plus the keyset cursor.
		module: "alert-checks",
		name: "listRuleChecksQuery",
		label: "filteredCursor",
		compile: () =>
			CH.compileUnsafe(
				CH.listRuleChecksQuery({
					limit: 50,
					groupKey: "api",
					status: "breached",
					since: START_UTC,
					until: END_UTC,
					beforeTimestamp: END_UTC,
					beforeGroupKey: "api",
				}),
				{
					...alertWindow,
					groupKey: "api",
					status: "breached",
					beforeTimestamp: END_UTC,
					beforeGroupKey: "api",
				},
			),
	},
	{
		// backend AlertFlowBacktestService, a week of a flow's rules' checks, oldest first.
		module: "alert-checks",
		name: "flowBacktestChecksQuery",
		label: "twoRules",
		compile: () =>
			CH.compileUnsafe(
				CH.flowBacktestChecksQuery({
					ruleIds: [RULE_ID, "rule_other"],
					limit: CH.FLOW_BACKTEST_CHECKS_CAP,
				}),
				{ orgId: ORG_ID, since: START_UTC, until: END_UTC },
			),
	},
	{
		// backend AlertReadModelsService, top groups for the checks chart.
		module: "alert-checks",
		name: "alertCheckGroupTotalsQuery",
		label: "default",
		compile: () =>
			CH.compileUnsafe(
				CH.alertCheckGroupTotalsQuery({ since: START_UTC, until: END_UTC, limit: 20 }),
				alertWindow,
			),
	},
	{
		// backend AlertReadModelsService, bucketed checks for those groups.
		module: "alert-checks",
		name: "alertChecksSummaryQuery",
		label: "topGroups",
		compile: () =>
			CH.compileUnsafe(CH.alertChecksSummaryQuery({ topGroupKeys: ["api", "web"] }), {
				...alertWindow,
				bucketSeconds: 300,
			}),
	},
	{
		module: "alert-checks",
		name: "alertChecksSummaryQuery",
		label: "noGroups",
		compile: () =>
			CH.compileUnsafe(CH.alertChecksSummaryQuery({ topGroupKeys: [] }), {
				...alertWindow,
				bucketSeconds: 300,
			}),
	},

	// backend AnomalyDetectionService, detector baselines on the hours its windows straddle.
	{
		module: "anomaly",
		name: "anomalyTraceSignalsQuery",
		label: "baselineHours",
		compile: () => CH.compileUnsafe(CH.anomalyTraceSignalsQuery({ hoursOfDay: [8, 9, 10, 11] }), window),
	},
	// AnomalyDetectionService, the rolling 60-minute current window.
	{
		module: "anomaly",
		name: "anomalyTraceSignalsWindowQuery",
		label: "lastHour",
		compile: () => CH.compileUnsafe(CH.anomalyTraceSignalsWindowQuery(), window),
	},
	// The same reads on the entry-point rollups, for clusters without the request rollup.
	{
		module: "anomaly",
		name: "anomalyEntrySignalsQuery",
		label: "baselineHours",
		compile: () => CH.compileUnsafe(CH.anomalyEntrySignalsQuery({ hoursOfDay: [8, 9, 10, 11] }), window),
	},
	{
		module: "anomaly",
		name: "anomalyEntrySignalsWindowQuery",
		label: "lastHour",
		compile: () => CH.compileUnsafe(CH.anomalyEntrySignalsWindowQuery(), window),
	},
	{
		module: "anomaly",
		name: "anomalyLogVolumeQuery",
		label: "baselineHours",
		compile: () => CH.compileUnsafe(CH.anomalyLogVolumeQuery({ hoursOfDay: [8, 9, 10, 11] }), window),
	},
	// AnomalyDetectionService, error-spike current and baseline windows.
	{
		module: "anomaly",
		name: "anomalyErrorSpikeCurrentQuery",
		label: "default",
		compile: () =>
			CH.compileUnsafe(CH.anomalyErrorSpikeCurrentQuery({}), {
				orgId: ORG_ID,
				startTime: START_UTC,
				endTime: END_UTC,
			}),
	},
	{
		module: "anomaly",
		name: "anomalyErrorSpikeBaselineQuery",
		label: "default",
		compile: () =>
			CH.compileUnsafe(CH.anomalyErrorSpikeBaselineQuery({}), {
				orgId: ORG_ID,
				startTime: START_UTC,
				endTime: END_UTC,
			}),
	},
	// AnomalyDetectionService, the incident detail chart series.
	{
		module: "anomaly",
		name: "anomalyTraceSignalTimeseriesQuery",
		label: "default",
		compile: () =>
			CH.compileUnsafe(CH.anomalyTraceSignalTimeseriesQuery(), {
				...window,
				serviceName: "api",
				deploymentEnv: "production",
			}),
	},
	{
		module: "anomaly",
		name: "anomalyEntrySignalTimeseriesQuery",
		label: "default",
		compile: () =>
			CH.compileUnsafe(CH.anomalyEntrySignalTimeseriesQuery(), {
				...window,
				serviceName: "api",
				deploymentEnv: "production",
			}),
	},
	{
		module: "anomaly",
		name: "anomalyLogVolumeTimeseriesQuery",
		label: "default",
		compile: () =>
			CH.compileUnsafe(CH.anomalyLogVolumeTimeseriesQuery(), {
				...window,
				serviceName: "api",
				deploymentEnv: "production",
			}),
	},
	{
		module: "anomaly",
		name: "anomalyErrorSpikeTimeseriesQuery",
		label: "default",
		compile: () =>
			CH.compileUnsafe(CH.anomalyErrorSpikeTimeseriesQuery(), {
				...window,
				fingerprintHash: FINGERPRINT,
				deploymentEnv: "production",
				bucketSeconds: 300,
			}),
	},

	// backend telemetry-liveness, the auto-resolve liveness probes.
	{
		module: "liveness",
		name: "serviceLivenessQuery",
		label: "allEnvironments",
		compile: () => CH.compileUnsafe(CH.serviceLivenessQuery({}), { ...window, serviceName: "api" }),
	},
	{
		module: "liveness",
		name: "serviceLivenessQuery",
		label: "scopedEnvironment",
		compile: () =>
			CH.compileUnsafe(CH.serviceLivenessQuery({ scopeToEnvironment: true }), {
				...window,
				serviceName: "api",
				deploymentEnv: "production",
			}),
	},
	{
		module: "liveness",
		name: "orgTelemetryPulseQuery",
		label: "default",
		compile: () => CH.compileUnionUnsafe(CH.orgTelemetryPulseQuery(), window),
	},
]

/**
 * Compile a registry definition from a sample request, so the sweep covers the
 * definition's payload mapping as well as the builder it calls.
 */
/** A sample request, decoded as the HTTP boundary decodes one. */
const sample = <A, I>(schema: Schema.Codec<A, I>, raw: I): A => Schema.decodeSync(schema)(raw)

const viaRegistry = <Payload, Row>(definition: QueryDefinition<Payload, Row>, payload: Payload) =>
	runCompile(definition.compile(payload, ORG_ID, baselineWarehouseCapabilities()))

/** The request window every registry payload carries. */
const span = { startTime: START_TIME, endTime: END_TIME }
const serviceOperationsRequest = sample(ServiceOperationsRequest, {
	...span,
	serviceName: "api",
	environments: ["production"],
	limit: 50,
})

// Infra pages and the service-map / service-infra compiles.
const infraFixtures: ReadonlyArray<BuilderFixture> = [
	{
		module: "infra",
		name: "listHostsQuery",
		label: "searchPaged",
		compile: () =>
			viaRegistry(
				Queries.listHosts,
				sample(ListHostsRequest, { ...span, search: "ip-10", limit: 50, offset: 50 }),
			),
	},
	{
		// A cluster without infra_metrics_hourly (migration 0078).
		module: "infra",
		name: "listHostsQuery",
		label: "rawTier",
		compile: () =>
			viaRegistry(
				Queries.listHostsRaw,
				sample(ListHostsRequest, { ...span, search: "ip-10", limit: 50, offset: 50 }),
			),
	},
	{
		module: "infra",
		name: "hostDetailSummaryQuery",
		label: "default",
		compile: () =>
			viaRegistry(
				Queries.hostDetailSummary,
				sample(HostDetailSummaryRequest, { ...span, hostName: "ip-10-0-1-42" }),
			),
	},
	{
		module: "infra",
		name: "hostDetailSummaryQuery",
		label: "rawTier",
		compile: () =>
			viaRegistry(
				Queries.hostDetailSummaryRaw,
				sample(HostDetailSummaryRequest, { ...span, hostName: "ip-10-0-1-42" }),
			),
	},
	{
		// apps/api route `hostInfraTimeseries` network metric.
		module: "infra",
		name: "hostNetworkTimeseriesQuery",
		label: "default",
		compile: () =>
			CH.compileUnsafe(CH.hostNetworkTimeseriesQuery({ hostName: "ip-10-0-1-42" }), {
				...window,
				bucketSeconds: 60,
			}),
	},
	{
		// Default sort.
		module: "infra",
		name: "listPodsQuery",
		label: "default",
		compile: () => viaRegistry(Queries.listPods, sample(ListPodsRequest, { ...span, limit: 50 })),
	},
	{
		// Same call site with a fleet scope, which wraps the list in a scoped subquery.
		module: "infra",
		name: "listPodsQuery",
		label: "scopedFiltered",
		compile: () =>
			CH.compileUnsafe(
				CH.listPodsQuery({
					search: "checkout",
					namespaces: ["prod"],
					excludedNodeNames: ["node-a"],
					scope: "saturated",
					sortBy: "cpuUsage",
					sortDir: "desc",
					limit: 50,
				}),
				window,
			),
	},
	{
		module: "infra",
		name: "listPodsSummaryQuery",
		label: "filtered",
		compile: () =>
			viaRegistry(
				Queries.listPodsCount,
				sample(ListPodsRequest, { ...span, namespaces: ["prod"], clusters: ["eu-1"] }),
			),
	},
	{
		module: "infra",
		name: "podDetailSummaryQuery",
		label: "default",
		compile: () =>
			viaRegistry(
				Queries.podDetailSummary,
				sample(PodDetailSummaryRequest, { ...span, podName: "checkout-7d9f", namespace: "prod" }),
			),
	},
	{
		module: "infra",
		name: "listWorkloadsQuery",
		label: "deployments",
		compile: () =>
			viaRegistry(
				Queries.listWorkloads,
				sample(ListWorkloadsRequest, {
					...span,
					kind: "deployment",
					namespaces: ["prod"],
					limit: 50,
				}),
			),
	},
	{
		module: "infra",
		name: "workloadDetailSummaryQuery",
		label: "default",
		compile: () =>
			viaRegistry(
				Queries.workloadDetailSummary,
				sample(WorkloadDetailSummaryRequest, {
					...span,
					kind: "deployment",
					workloadName: "checkout",
					namespace: "prod",
				}),
			),
	},
	{
		// The pod and workload reads on a cluster without infra_metrics_hourly (migration 0078).
		module: "infra",
		name: "listPodsQuery",
		label: "rawTier",
		compile: () => viaRegistry(Queries.listPodsRaw, sample(ListPodsRequest, { ...span, limit: 50 })),
	},
	{
		module: "infra",
		name: "podDetailSummaryQuery",
		label: "rawTier",
		compile: () =>
			viaRegistry(
				Queries.podDetailSummaryRaw,
				sample(PodDetailSummaryRequest, { ...span, podName: "checkout-7d9f", namespace: "prod" }),
			),
	},
	{
		module: "infra",
		name: "listPodsSummaryQuery",
		label: "rawTier",
		compile: () =>
			viaRegistry(
				Queries.listPodsCountRaw,
				sample(ListPodsRequest, { ...span, namespaces: ["prod"], clusters: ["eu-1"] }),
			),
	},
	{
		module: "infra",
		name: "listWorkloadsQuery",
		label: "rawTier",
		compile: () =>
			viaRegistry(
				Queries.listWorkloadsRaw,
				sample(ListWorkloadsRequest, {
					...span,
					kind: "deployment",
					namespaces: ["prod"],
					limit: 50,
				}),
			),
	},
	{
		module: "infra",
		name: "workloadDetailSummaryQuery",
		label: "rawTier",
		compile: () =>
			viaRegistry(
				Queries.workloadDetailSummaryRaw,
				sample(WorkloadDetailSummaryRequest, {
					...span,
					kind: "deployment",
					workloadName: "checkout",
					namespace: "prod",
				}),
			),
	},
	{
		module: "service-infra",
		name: "serviceWorkloadsSQL",
		label: "default",
		compile: () =>
			viaRegistry(
				Queries.serviceWorkloads,
				sample(ServiceWorkloadsRequest, { ...span, services: ["api", "checkout"] }),
			),
		sampleValues: { workloadKind: "deployment" },
	},
	{
		module: "service-infra",
		name: "serviceRuntimesSQL",
		label: "default",
		compile: () =>
			viaRegistry(
				Queries.serviceRuntimes,
				sample(ServiceRuntimesRequest, { ...span, services: ["api", "checkout"] }),
			),
	},
	{
		// backend ServiceMapRollupService, the hourly resolutions rollup.
		module: "service-map-rollup",
		name: "serviceMapResolutionsRollupSQL",
		label: "default",
		compile: () =>
			runCompile(
				CH.serviceMapResolutionsRollupSQL({
					orgId: ORG_ID,
					hourStart: START_TIME,
					hourEnd: END_TIME,
				}),
			),
		sampleValues: { OrgId: ORG_ID },
	},
	{
		module: "service-map",
		name: "servicePlatformsSQL",
		label: "envFiltered",
		compile: () =>
			viaRegistry(
				Queries.servicePlatforms,
				sample(ServicePlatformsRequest, { ...span, deploymentEnv: "production" }),
			),
	},
]

// Service detail raw fallbacks, health, and single trace/log lookups.
const remainderFixtures: ReadonlyArray<BuilderFixture> = [
	{
		// apps/api route `getLog`, keyed by the span it belongs to.
		module: "logs",
		name: "getLogByKeyQuery",
		label: "bySpan",
		compile: () =>
			CH.compileUnsafe(
				CH.getLogByKeyQuery({
					serviceName: "api",
					traceId: TRACE_ID,
					spanId: SPAN_ID,
					fidelity: true,
				}),
				{
					...window,
					timestamp: START_TIME,
				},
			),
	},
	{
		// The same route on a warehouse below migration 0085.
		module: "logs",
		name: "getLogByKeyQuery",
		label: "bySpanWithoutFidelity",
		compile: () =>
			CH.compileUnsafe(
				CH.getLogByKeyQuery({ serviceName: "api", traceId: TRACE_ID, spanId: SPAN_ID }),
				{
					...window,
					timestamp: START_TIME,
				},
			),
	},
	{
		// backend TelemetryReadService, v2 `GET /logs/:id` by record identity.
		module: "logs",
		name: "getLogByKeyQuery",
		label: "byRecordIdentity",
		compile: () =>
			CH.compileUnsafe(CH.getLogByKeyQuery({ recordIdentity: FINGERPRINT }), {
				...window,
				timestamp: START_TIME,
			}),
	},
	{
		// The pre-0008 fallback.
		module: "service-endpoints",
		name: "serviceEndpointsSummaryRawQuery",
		label: "envFiltered",
		compile: () => viaRegistry(Queries.serviceEndpointsSummaryRaw, serviceOperationsRequest),
	},
	{
		module: "service-operations",
		name: "serviceOperationsSummaryRawQuery",
		label: "envFiltered",
		compile: () => viaRegistry(Queries.serviceOperationsSummaryRaw, serviceOperationsRequest),
	},
	{
		module: "service-operations",
		name: "serviceOperationsTimeseriesRawQuery",
		label: "default",
		compile: () =>
			viaRegistry(Queries.serviceOperationsTimeseriesRaw, {
				...sample(ServiceOperationsRequest, { ...span, serviceName: "api" }),
				spanNames: ["GET /v2/services", "POST /v2/alerts"],
				bucketSeconds: 300,
			}),
	},
	{
		module: "services",
		name: "serviceHealthSnapshotQuery",
		label: "envFiltered",
		compile: () =>
			viaRegistry(
				Queries.serviceHealthSnapshot,
				sample(ServiceHealthSnapshotRequest, { ...span, environments: ["production"] }),
			),
	},
	{
		// Also TelemetryReadService.
		module: "services",
		name: "serviceHealthBaselineQuery",
		label: "filtered",
		compile: () =>
			viaRegistry(
				Queries.serviceHealthBaseline,
				sample(ServiceHealthBaselineRequest, {
					...span,
					environments: ["production"],
					namespaces: ["backend"],
				}),
			),
	},
	{
		// backend TelemetryReadService, the org-wide environment list.
		module: "services",
		name: "serviceEnvironmentsQuery",
		label: "orgWide",
		compile: () => CH.compileUnsafe(CH.serviceEnvironmentsQuery(), window),
	},
	{
		module: "services",
		name: "serviceEnvironmentsQuery",
		label: "oneService",
		compile: () => viaRegistry(Queries.serviceEnvironments, { ...span, serviceName: "api" }),
	},
	{
		// With a comparison period.
		module: "services",
		name: "serviceUsageWithPreviousQuery",
		label: "default",
		compile: () =>
			viaRegistry(
				Queries.serviceUsage,
				sample(ServiceUsageRequest, {
					...span,
					service: "api",
					previousStartTime: "2025-12-30 06:45:00",
					previousEndTime: START_TIME,
				}),
			),
	},
	{
		// runtime span estimate before a raw traces breakdown.
		module: "services",
		name: "traceSpanVolumeByServiceQuery",
		label: "default",
		compile: () => CH.compileUnsafe(CH.traceSpanVolumeByServiceQuery(), window),
	},
	{
		// backend TelemetryReadService, v2 trace search.
		module: "traces",
		name: "traceSummariesQuery",
		label: "filtered",
		compile: () =>
			CH.compileUnsafe(
				CH.traceSummariesQuery({
					serviceName: "api",
					hasError: true,
					httpMethod: "GET",
					deploymentEnv: "production",
					limit: 50,
				}),
				window,
			),
	},
	{
		// v2 trace search as the iOS Traces tab sends it: root scope, no filters.
		module: "traces",
		name: "traceSummariesQuery",
		label: "root-scope",
		compile: () => CH.compileUnsafe(CH.traceSummariesQuery({ spanScope: "root", limit: 51 }), window),
	},
	{
		// v2 trace search, root scope with a filter trace_list_mv cannot express.
		module: "traces",
		name: "traceSummariesQuery",
		label: "root-scope-raw",
		compile: () =>
			CH.compileUnsafe(
				CH.traceSummariesQuery({
					spanScope: "root",
					httpRoute: "/users/:id",
					hasError: true,
					limit: 51,
				}),
				window,
			),
	},
	{
		// runtime query engine, grouped traces list.
		module: "traces",
		name: "traceListQuery",
		label: "grouped",
		compile: () =>
			CH.compileUnsafe(
				CH.traceListQuery({ serviceName: "api", rootOnly: false, limit: 25, sortBy: "timestamp" }),
				window,
			),
	},
	{
		// Rootless traces: stage 1 groups `trace_index`, service filters match any span.
		module: "traces",
		name: "traceListQuery",
		label: "index-missing-root",
		compile: () =>
			CH.compileUnsafe(
				CH.traceListQuery({ root: "missing", serviceName: "api", rootOnly: false, limit: 25 }),
				window,
			),
	},
	{
		// Span count sort and bounds over stored roots: the root filters narrow the index page.
		module: "traces",
		name: "traceListQuery",
		label: "index-span-count",
		compile: () =>
			CH.compileUnsafe(
				CH.traceListQuery({
					serviceName: "api",
					rootOnly: false,
					limit: 25,
					offset: 25,
					sortBy: "spanCount",
					minSpanCount: 20,
					maxSpanCount: 5000,
				}),
				window,
			),
	},
	{
		module: "probes",
		name: "probeBasisQuery",
		label: "affected-and-reference",
		compile: () =>
			CH.compileUnsafe(
				CH.probeBasisQuery({
					...PROBE,
					trace_id: TRACE_ID,
					reference_trace_id: REFERENCE_TRACE_ID,
				}),
				window,
			),
	},
	{
		module: "probes",
		name: "probeDeliveryQuery",
		label: "one-event",
		compile: () => CH.compileUnsafe(CH.probeDeliveryQuery(PROBE), window),
	},
	{
		module: "probes",
		name: "probeSamplesQuery",
		label: "argument-groups",
		compile: () => CH.compileUnsafe(CH.probeSamplesQuery(PROBE, { kind: "error" }), window),
	},
	{
		module: "probes",
		name: "probeSamplesQuery",
		label: "latency",
		compile: () =>
			CH.compileUnsafe(CH.probeSamplesQuery(PROBE, { kind: "latency", threshold_ms: 100 }), window),
	},
	{
		module: "traces",
		name: "traceRootFacetQuery",
		label: "default",
		compile: () => CH.compileUnsafe(CH.traceRootFacetQuery({ serviceName: "api" }), window),
	},
	{
		module: "traces",
		name: "traceIndexMeasuresQuery",
		label: "page-enrichment",
		compile: () =>
			CH.compileUnsafe(CH.traceIndexMeasuresQuery({ traceIds: [TRACE_ID, "trace-b"] }), window),
	},
	{
		// The trace list's GenAI columns: the page's ids against the GenAI span index.
		module: "trace-genai",
		name: "traceGenAiMeasuresQuery",
		label: "page-enrichment",
		compile: () =>
			CH.compileUnsafe(CH.traceGenAiMeasuresQuery({ traceIds: [TRACE_ID, "trace-b"] }), window),
	},
	{
		module: "traces",
		name: "spanLinkedFromQuery",
		label: "one-span",
		compile: () =>
			CH.compileUnsafe(
				CH.spanLinkedFromQuery({ traceId: TRACE_ID, spanId: "00f067aa0ba902b7", limit: 51 }),
				window,
			),
	},
	{
		// The unbounded fallback.
		module: "errors",
		name: "traceTimeProbeQuery",
		label: "default",
		compile: () => viaRegistry(Queries.spanHierarchyProbe, { traceId: TRACE_ID }),
	},
	{
		module: "errors",
		name: "recentTraceTimeProbeQuery",
		label: "openEnded",
		compile: () =>
			viaRegistry(Queries.spanHierarchyProbeRecent, { traceId: TRACE_ID, startTime: START_TIME }),
	},
	{
		// inspect-trace, the bounded probe tier.
		module: "errors",
		name: "recentTraceTimeProbeQuery",
		label: "endBounded",
		compile: () =>
			CH.compileUnsafe(CH.recentTraceTimeProbeQuery({ traceId: TRACE_ID, endBounded: true }), window),
	},
	// apps/api route `metricDistribution`: the metric page's histogram heatmap.
	...Arr.map(["histogram", "exponential_histogram"] as const, (metricType): BuilderFixture => ({
		module: "metrics",
		name: "histogramDistributionQuery",
		label: metricType,
		compile: () =>
			viaRegistry(
				Queries.metricDistribution,
				sample(MetricDistributionRequest, {
					...span,
					bucketSeconds: 300,
					filters: { metricName: "http.server.request.duration", metricType, serviceName: "api" },
				}),
			),
	})),
	{
		// observability metricDistribution: the units of the datapoints a distribution read.
		module: "metrics",
		name: "histogramUnitsQuery",
		label: "filtered",
		compile: () =>
			CH.compileUnsafe(
				CH.histogramUnitsQuery({
					metricType: "histogram",
					serviceName: "api",
					environments: ["production"],
				}),
				{ ...window, metricName: "http.server.request.duration" },
			),
	},
	{
		// apps/api route `metricExemplars`: the traces behind the metric chart.
		module: "metrics",
		name: "metricExemplarsQuery",
		label: "chart",
		compile: () =>
			viaRegistry(
				Queries.metricExemplars,
				sample(MetricExemplarsRequest, {
					...span,
					bucketSeconds: 300,
					filters: { metricName: "http.server.request.duration", metricType: "histogram" },
				}),
			),
	},
	{
		// The same route reading one picked heatmap cell.
		module: "metrics",
		name: "metricExemplarsQuery",
		label: "cell",
		compile: () =>
			viaRegistry(
				Queries.metricExemplars,
				sample(MetricExemplarsRequest, {
					...span,
					bucketSeconds: 300,
					filters: { metricName: "http.server.request.duration", metricType: "histogram" },
					cell: { bucket: START_TIME, lowerBound: 0.1, upperBound: 1 },
					perBucket: 20,
				}),
			),
	},
	// The catalog with each metric's temporalities, and one metric's from its raw points for the
	// hours written before the catalog column.
	...Arr.map(
		[
			["org-wide", {}],
			["one metric", { exactName: "http.server.request.duration", metricType: "histogram" }],
		] as const,
		([label, opts]): BuilderFixture => ({
			module: "metrics",
			name: "listMetricsWithTemporalityQuery",
			label,
			compile: () => CH.compileUnsafe(CH.listMetricsWithTemporalityQuery(opts), window),
		}),
	),
	...Arr.map(
		[
			["sum", "sum", undefined, undefined],
			["histogram of one service", "histogram", "api", undefined],
			// 2026-01-01 11:00 to 12:00 UTC: the two hours the catalog could not name.
			["sum, unknown hours only", "sum", undefined, { fromSec: 1767265200, toSec: 1767268800 }],
		] as const,
		([label, metricType, serviceName, unknownHours]): BuilderFixture => ({
			module: "metrics",
			name: "metricTemporalityRawQuery",
			label,
			compile: () =>
				CH.compileUnsafe(CH.metricTemporalityRawQuery({ metricType, serviceName, unknownHours }), {
					...window,
					metricName: "http.server.request.duration",
				}),
		}),
	),
	// query_data's unit line: every unit a metric declared in range, newest first.
	...Arr.map(
		[
			["org-wide", undefined],
			["one service", "api"],
		] as const,
		([label, serviceName]): BuilderFixture => ({
			module: "metrics",
			name: "metricDeclaredUnitsQuery",
			label,
			compile: () =>
				CH.compileUnsafe(
					CH.metricDeclaredUnitsQuery({
						metricName: "http.server.request.duration",
						metricType: "histogram",
						serviceName,
					}),
					window,
				),
		}),
	),
]

const searchConsoleWindow = {
	orgId: ORG_ID,
	siteUrl: "sc-domain:maple.dev",
	startDate: "2026-10-01 00:00:00",
	endDate: "2026-10-28 00:00:00",
}

const searchConsoleFixtures: ReadonlyArray<BuilderFixture> = [
	{
		module: "search-console",
		name: "searchConsoleOverviewQuery",
		label: "default",
		compile: () =>
			CH.compileUnsafe(CH.searchConsoleOverviewQuery(), {
				...searchConsoleWindow,
				previousStartDate: "2026-09-03 00:00:00",
			}),
	},
	{
		module: "search-console",
		name: "searchConsoleTimeseriesQuery",
		label: "default",
		compile: () => CH.compileUnsafe(CH.searchConsoleTimeseriesQuery(), searchConsoleWindow),
	},
	{
		module: "search-console",
		name: "searchConsoleTopQueriesQuery",
		label: "filtered",
		compile: () =>
			CH.compileUnsafe(
				CH.searchConsoleTopQueriesQuery({
					sortBy: "position",
					country: "deu",
					device: "mobile",
					limit: 50,
				}),
				searchConsoleWindow,
			),
	},
	{
		module: "search-console",
		name: "searchConsoleTopPagesQuery",
		label: "default",
		compile: () => CH.compileUnsafe(CH.searchConsoleTopPagesQuery({ limit: 50 }), searchConsoleWindow),
	},
	{
		module: "search-console",
		name: "searchConsoleLandingPagesQuery",
		label: "default",
		compile: () =>
			CH.compileUnsafe(CH.searchConsoleLandingPagesQuery({ limit: 100 }), searchConsoleWindow),
	},
	{
		module: "web-analytics",
		name: "webAnalyticsEntryPagesQuery",
		label: "landing-paths",
		compile: () =>
			CH.compileUnsafe(
				CH.webAnalyticsEntryPagesQuery({ entryPaths: ["/", "/pricing"], traffic: "humans" }),
				window,
			),
	},
]

const costWindow = {
	orgId: ORG_ID,
	previousStartDate: "2026-09-01 00:00:00",
	startDate: "2026-10-01 00:00:00",
	endDate: "2026-10-30 00:00:00",
}

const costFilters = {
	sourceIds: ["0f6f2c1e-7a55-4c0e-9a3b-0d2c7e5b9a11"],
	values: { region: ["us-east-1", "global"] },
}

/** What the page reads: the same filters, in the one currency it picked. */
const costRead = { ...costFilters, currency: "USD" }

const costFixtures: ReadonlyArray<BuilderFixture> = [
	{
		module: "cost",
		name: "costCurrenciesQuery",
		label: "filtered",
		compile: () => CH.compileUnsafe(CH.costCurrenciesQuery(costFilters), costWindow),
	},
	{
		module: "cost",
		name: "costTotalsQuery",
		label: "filtered",
		compile: () => CH.compileUnsafe(CH.costTotalsQuery(costFilters), costWindow),
	},
	{
		module: "cost",
		name: "costTotalsQuery",
		label: "inOneCurrency",
		compile: () => CH.compileUnsafe(CH.costTotalsQuery(costRead), costWindow),
	},
	{
		module: "cost",
		name: "costTimeseriesQuery",
		label: "byCloudServiceTopKeys",
		compile: () =>
			CH.compileUnsafe(
				CH.costTimeseriesQuery({
					...costRead,
					dimension: "cloud_service",
					keys: ["Amazon Elastic Compute Cloud - Compute", "Amazon Elastic Load Balancing"],
				}),
				costWindow,
			),
	},
	{
		module: "cost",
		name: "costBreakdownQuery",
		label: "byUsageTypeEffectiveByChange",
		compile: () =>
			CH.compileUnsafe(
				CH.costBreakdownQuery({
					...costRead,
					dimension: "usage_type",
					metric: "effective",
					sortBy: "change",
					limit: 25,
				}),
				costWindow,
			),
	},
	{
		module: "cost",
		name: "costBreakdownQuery",
		label: "byServiceWithLinks",
		compile: () =>
			CH.compileUnsafe(
				CH.costBreakdownQuery({
					...costRead,
					dimension: "service",
					serviceLinks: [
						{ match: "resource", value: "web", serviceName: "storefront" },
						{ match: "cloud_service", value: "AWS Lambda", serviceName: "checkout" },
						{ match: "account", value: "123456789012", serviceName: "platform" },
					],
				}),
				costWindow,
			),
	},
]

export const builderFixtures: ReadonlyArray<BuilderFixture> = [
	...costFixtures,
	...searchConsoleFixtures,
	...productEventsFixtures,
	...productEventsExploreFixtures,
	// Person and group properties.
	{
		module: "person-properties",
		name: "personPropertyStatesQuery",
		label: "user profile",
		compile: () =>
			CH.compileUnsafe(CH.personPropertyStatesQuery({ kind: "user", ids: ["user_a"] }), window),
	},
	{
		module: "person-properties",
		name: "personPropertyKeysQuery",
		label: "user",
		compile: () => CH.compileUnsafe(CH.personPropertyKeysQuery({ kind: "user" }), window),
	},
	{
		module: "person-properties",
		name: "personPropertyValuesQuery",
		label: "group",
		compile: () => CH.compileUnsafe(CH.personPropertyValuesQuery({ kind: "group", key: "tier" }), window),
	},
	// Signal presence — the org-wide "have you ever sent this?" probe behind every
	// empty state (packages/backend/src/services/org/SignalPresenceService.ts). One fixture
	// suffices: the builder takes no options, so there is only one SQL shape.
	{
		module: "signal-presence",
		name: "signalPresenceQuery",
		label: "default",
		compile: () => CH.compileUnionUnsafe(CH.signalPresenceQuery(), window),
	},
	// Migrations: when each service's live data began (`live-detection.ts`).
	{
		module: "migration-live",
		name: "migrationArrivedQuery",
		label: "default",
		compile: () => CH.compileUnsafe(CH.migrationArrivedQuery(["api", "web"]), window),
	},
	{
		module: "migration-live",
		name: "migrationFirstLiveQuery",
		label: "default",
		compile: () => CH.compileUnionUnsafe(CH.migrationFirstLiveQuery(["api", "web"]), window),
	},
	// The days Maple already has when an import begins (`known-days.ts`).
	...Arr.map(["logs", "traces"] as const, (signal) => ({
		module: "migration-live",
		name: "migrationKnownDaysQuery",
		label: signal,
		compile: () => CH.compileUnionUnsafe(CH.migrationKnownDaysQuery(signal, ["api", "web"]), window),
	})),
	...Arr.map(["logs", "traces", "metrics"] as const, (signal) => ({
		module: "migration-live",
		name: "migrationOwnDaysQuery",
		label: signal,
		compile: () => CH.compileUnionUnsafe(CH.migrationOwnDaysQuery(signal, ["api", "web"]), window),
	})),
	{
		module: "migration-live",
		name: "migrationMetricDaysQuery",
		label: "default",
		compile: () => CH.compileUnsafe(CH.migrationMetricDaysQuery(["api", "web"]), window),
	},
	// How much of an import arrived (`count-imported.ts`).
	...Arr.map(["logs", "traces", "metrics", "events"] as const, (signal) => ({
		module: "migration-live",
		name: "migrationImportedCountQuery",
		label: signal,
		compile: () =>
			CH.compileUnionUnsafe(CH.migrationImportedCountQuery(signal), {
				...window,
				migrationId: "11111111-1111-4111-8111-111111111111",
			}),
	})),
	// SLOs (SlosService): the budget window, the hourly budget chart, the minute burn windows.
	{
		module: "slos",
		name: "sloTotalsQuery",
		label: "availability",
		compile: () =>
			CH.compileUnsafe(
				CH.sloTotalsQuery({
					serviceName: "api",
					environments: ["production"],
					sli: { _tag: "availability" },
				}),
				window,
			),
	},
	{
		module: "slos",
		name: "sloTotalsQuery",
		label: "latency",
		compile: () =>
			CH.compileUnsafe(
				CH.sloTotalsQuery({
					serviceName: "api",
					environments: [],
					sli: { _tag: "latency", thresholdMs: 500 },
				}),
				window,
			),
	},
	{
		module: "slos",
		name: "sloBucketsQuery",
		label: "hour",
		compile: () =>
			CH.compileUnsafe(
				CH.sloBucketsQuery(
					{ serviceName: "api", environments: [], sli: { _tag: "availability" } },
					"hour",
				),
				{ ...window, bucketSeconds: 3600 },
			),
	},
	{
		module: "slos",
		name: "sloBucketsQuery",
		label: "minute",
		compile: () =>
			CH.compileUnsafe(
				CH.sloBucketsQuery(
					{ serviceName: "api", environments: [], sli: { _tag: "availability" } },
					"minute",
				),
				{ ...window, bucketSeconds: 60 },
			),
	},
	{
		// The SLOs tab: every SLO's window totals in one read per (SLI, window).
		module: "slos",
		name: "sloTotalsByServiceQuery",
		label: "default",
		compile: () =>
			CH.compileUnsafe(
				CH.sloTotalsByServiceQuery({
					serviceNames: ["api", "checkout"],
					sli: { _tag: "availability" },
				}),
				window,
			),
	},
	{
		// The SLOs tab: every SLO's four burn windows in one read per SLI.
		module: "slos",
		name: "sloBurnByServiceQuery",
		label: "default",
		compile: () =>
			CH.compileUnsafe(
				CH.sloBurnByServiceQuery({
					serviceNames: ["api", "checkout"],
					sli: { _tag: "latency", thresholdMs: 500 },
				}),
				window,
			),
	},
	// Audit log listing (packages/backend/src/services/audit/AuditLogService.ts `list`).
	{
		module: "audit-log",
		name: "auditLogEntriesQuery",
		label: "default",
		compile: () => CH.compileUnsafe(CH.auditLogEntriesQuery({ limit: 50, offset: 0 }), { orgId: ORG_ID }),
	},
	{
		// Every optional filter bound at once, including the raw `has(...)` clause.
		module: "audit-log",
		name: "auditLogEntriesQuery",
		label: "filtered",
		compile: () =>
			CH.compileUnsafe(
				CH.auditLogEntriesQuery({
					actorType: true,
					userId: true,
					apiKeyId: true,
					actorId: true,
					affectedUserId: true,
					action: true,
					outcome: true,
					resourceType: true,
					resourceId: true,
					changedField: true,
					requestId: true,
					since: true,
					until: true,
					excludeActionSuffixes: [".read", ".called"],
					limit: 50,
					offset: 50,
				}),
				{
					orgId: ORG_ID,
					actorType: "user",
					userId: "user_1",
					apiKeyId: "key_1",
					actorId: "actor_1",
					affectedUserId: "user_2",
					action: "dashboard.updated",
					outcome: "allowed",
					resourceType: "dashboard",
					resourceId: "dash_1",
					changedField: "name",
					requestId: "ray",
					since: START_TIME,
					until: END_TIME,
				},
			),
	},
	{
		module: "audit-log",
		name: "auditLogEntriesQuery",
		label: "cursor",
		compile: () =>
			CH.compileUnsafe(CH.auditLogEntriesQuery({ before: true, limit: 51, offset: 0 }), {
				orgId: ORG_ID,
				beforeOccurredAt: END_TIME,
				beforeId: "entry_1",
			}),
	},
	// Audit trail listing (packages/backend/src/services/audit-trail/AuditTrailService.ts `list`).
	{
		module: "audit-trail",
		name: "auditTrailEventsQuery",
		label: "default",
		compile: () => CH.compileUnsafe(CH.auditTrailEventsQuery({ limit: 51 }), { orgId: ORG_ID }),
	},
	{
		// Every optional filter bound at once, with the keyset cursor.
		module: "audit-trail",
		name: "auditTrailEventsQuery",
		label: "filtered",
		compile: () =>
			CH.compileUnsafe(
				CH.auditTrailEventsQuery({
					provider: true,
					account: true,
					category: true,
					outcome: true,
					action: true,
					actor: true,
					actorAlias: true,
					since: true,
					until: true,
					before: true,
					limit: 51,
				}),
				{
					orgId: ORG_ID,
					provider: "github",
					account: "acme",
					category: "membership",
					outcome: "success",
					...CH.auditTrailActionParams("org.add_member"),
					actor: "octocat@acme.test",
					actorAlias: "user_1",
					since: START_TIME,
					until: END_TIME,
					beforeOccurredAt: END_TIME,
					beforeId: "0f6f2c1e7a554c0e9a3b0d2c7e5b9a11",
				},
			),
	},
	// Audit detection count (AuditTrailService.ts `count`), every optional filter bound.
	{
		module: "audit-trail",
		name: "auditTrailCountQuery",
		label: "filtered",
		compile: () =>
			CH.compileUnsafe(
				CH.auditTrailCountQuery({ provider: true, category: true, outcome: true, action: true }),
				{
					orgId: ORG_ID,
					provider: "vercel",
					category: "membership",
					outcome: "success",
					...CH.auditTrailActionParams("team.member.added"),
					start: START_TIME,
					end: END_TIME,
				},
			),
	},
	// Audit log sources (AuditTrailService.ts `providerStats`): events per platform in the window.
	{
		module: "audit-trail",
		name: "auditTrailSourcesQuery",
		label: "default",
		compile: () => CH.compileUnsafe(CH.auditTrailSourcesQuery(), { orgId: ORG_ID, since: START_TIME }),
	},
	// Cancellation evidence (CancellationTelemetryEvidence.read).
	{
		module: "cancellation-evidence",
		name: "cancellationServiceUsageQuery",
		label: "default",
		compile: () =>
			CH.compileUnsafe(CH.cancellationServiceUsageQuery({ limit: 15 }), {
				...window,
				splitTime: START_TIME,
			}),
	},
	{
		module: "cancellation-evidence",
		name: "cancellationServiceCountsQuery",
		label: "default",
		compile: () =>
			CH.compileUnsafe(CH.cancellationServiceCountsQuery(), { ...window, splitTime: START_TIME }),
	},
	{
		module: "cancellation-evidence",
		name: "cancellationResourceAttributesQuery",
		label: "default",
		compile: () =>
			CH.compileUnsafe(CH.cancellationResourceAttributesQuery({ limit: 500 }), {
				...window,
				splitTime: START_TIME,
			}),
	},
	{
		module: "cancellation-evidence",
		name: "cancellationResourceSpansQuery",
		label: "default",
		compile: () => CH.compileUnsafe(CH.cancellationResourceSpansQuery(), window),
	},
	{
		module: "cancellation-evidence",
		name: "cancellationErrorFingerprintsQuery",
		label: "default",
		compile: () =>
			CH.compileUnsafe(CH.cancellationErrorFingerprintsQuery(), { ...window, splitTime: START_TIME }),
	},
	{
		module: "cancellation-evidence",
		name: "cancellationAuditActionsQuery",
		label: "default",
		compile: () =>
			CH.compileUnsafe(CH.cancellationAuditActionsQuery({ limit: 25 }), {
				...window,
				splitTime: START_TIME,
			}),
	},
	{
		module: "cancellation-evidence",
		name: "cancellationAuditActorsQuery",
		label: "default",
		compile: () =>
			CH.compileUnsafe(CH.cancellationAuditActorsQuery(), { ...window, splitTime: START_TIME }),
	},
	{
		module: "cancellation-evidence",
		name: "cancellationToolCallsQuery",
		label: "default",
		compile: () =>
			CH.compileUnsafe(CH.cancellationToolCallsQuery({ limit: 15 }), {
				...window,
				splitTime: START_TIME,
			}),
	},
	{
		module: "cancellation-evidence",
		name: "cancellationAlertChecksQuery",
		label: "default",
		compile: () => CH.compileUnsafe(CH.cancellationAlertChecksQuery(), window),
	},
	{
		module: "cancellation-evidence",
		name: "cancellationErrorsByDayQuery",
		label: "default",
		compile: () => CH.compileUnsafe(CH.cancellationErrorsByDayQuery(), window),
	},
	{
		module: "cancellation-evidence",
		name: "cancellationProductEventsQuery",
		label: "default",
		compile: () =>
			CH.compileUnsafe(CH.cancellationProductEventsQuery({ limit: 50 }), {
				...window,
				splitTime: START_TIME,
				groupId: "org_customer",
			}),
	},
	// Session replay fixtures used by the replay routes.
	{
		module: "session-replays",
		name: "sessionReplaysListQuery",
		label: "default",
		compile: () => CH.compileUnsafe(CH.sessionReplaysListQuery({}), window),
	},
	{
		// Filters force the session_events semi-join + activity join branches.
		module: "session-replays",
		name: "sessionReplaysListQuery",
		label: "filtered",
		compile: () =>
			CH.compileUnsafe(
				CH.sessionReplaysListQuery({
					serviceName: "web",
					hasErrors: true,
					search: "checkout",
					userSearch: "ada",
					groupName: "Acme Inc",
					durationMinMs: 1_000,
					activeTimeMinMs: 500,
					limit: 50,
				}),
				window,
			),
	},
	{
		// The product_events semi-join behind the "Page visited" filter.
		module: "session-replays",
		name: "sessionReplaysListQuery",
		label: "page-visited",
		compile: () => CH.compileUnsafe(CH.sessionReplaysListQuery({ pagePath: "/pricing" }), window),
	},
	{
		// The tag semi-join: every requested tag, decided over the window's finalized rows.
		module: "session-replays",
		name: "sessionReplaysListQuery",
		label: "tagged",
		compile: () =>
			CH.compileUnsafe(CH.sessionReplaysListQuery({ tags: ["engaged", "signed_in"] }), window),
	},
	{
		module: "session-replays",
		name: "sessionReplaysFacetsQuery",
		label: "default",
		compile: () => CH.compileUnionUnsafe(CH.sessionReplaysFacetsQuery({}), window),
	},
	{
		// Covers the identity predicates, which are excluded from their own branch
		// (group) or narrow every branch (userSearch).
		module: "session-replays",
		name: "sessionReplaysFacetsQuery",
		label: "identity-filtered",
		compile: () =>
			CH.compileUnionUnsafe(
				CH.sessionReplaysFacetsQuery({ userSearch: "ada", groupName: "Acme Inc" }),
				window,
			),
	},
	{
		// A selected page narrows every other branch and is excluded from its own.
		module: "session-replays",
		name: "sessionReplaysFacetsQuery",
		label: "page-visited",
		compile: () => CH.compileUnionUnsafe(CH.sessionReplaysFacetsQuery({ pagePath: "/pricing" }), window),
	},
	{
		// Selected tags narrow every other branch and are excluded from the tag branch.
		module: "session-replays",
		name: "sessionReplaysFacetsQuery",
		label: "tagged",
		compile: () => CH.compileUnionUnsafe(CH.sessionReplaysFacetsQuery({ tags: ["engaged"] }), window),
	},
	{
		module: "session-replays",
		name: "getSessionReplayQuery",
		label: "default",
		compile: () =>
			CH.compileUnsafe(CH.getSessionReplayQuery({ startTime: START_UTC, endTime: END_UTC }), {
				orgId: ORG_ID,
				sessionId: SESSION_ID,
			}),
	},
	{
		module: "session-replays",
		name: "sessionReplayChunkIndexQuery",
		label: "default",
		compile: () =>
			CH.compileUnsafe(CH.sessionReplayChunkIndexQuery({ startTime: START_UTC, endTime: END_UTC }), {
				orgId: ORG_ID,
				sessionId: SESSION_ID,
			}),
	},
	{
		module: "session-replays",
		name: "sessionReplayEventsQuery",
		label: "default",
		compile: () =>
			CH.compileUnsafe(CH.sessionReplayEventsQuery({ startTime: START_UTC, endTime: END_UTC }), {
				orgId: ORG_ID,
				sessionId: SESSION_ID,
			}),
	},
	{
		// The shape playback actually emits: a bounded chunk window. Distinct SQL
		// from "default" (ChunkSeq predicates + LIMIT), so it needs its own sweep.
		module: "session-replays",
		name: "sessionReplayEventsQuery",
		label: "ranged",
		compile: () =>
			CH.compileUnsafe(
				CH.sessionReplayEventsQuery({
					startTime: START_UTC,
					endTime: END_UTC,
					fromChunkSeq: 16,
					toChunkSeq: 31,
					limit: 40,
				}),
				{ orgId: ORG_ID, sessionId: SESSION_ID },
			),
	},
	{
		module: "session-replays",
		name: "sessionsForTraceQuery",
		label: "default",
		compile: () => CH.compileUnsafe(CH.sessionsForTraceQuery({ traceId: TRACE_ID }), window),
	},
	{
		module: "session-replays",
		name: "sessionTraceSummariesQuery",
		label: "default",
		compile: () =>
			CH.compileUnsafe(
				CH.sessionTraceSummariesQuery({
					traceIds: [TRACE_ID],
					startTime: DateTime.makeUnsafe("2026-01-01T10:30:00Z"),
					endTime: DateTime.makeUnsafe("2026-01-03T14:15:00Z"),
				}),
				{ orgId: ORG_ID },
			),
	},

	// Session event fixtures used by the replay routes.
	{
		module: "session-events",
		name: "sessionTranscriptQuery",
		label: "default",
		compile: () =>
			CH.compileUnsafe(CH.sessionTranscriptQuery({ startTime: START_UTC, endTime: END_UTC }), {
				orgId: ORG_ID,
				sessionId: SESSION_ID,
			}),
	},
	{
		module: "session-events",
		name: "sessionActivityQuery",
		label: "default",
		compile: () =>
			CH.compileUnsafe(CH.sessionActivityQuery({ startTime: START_UTC, endTime: END_UTC }), {
				orgId: ORG_ID,
				sessionId: SESSION_ID,
			}),
	},

	...webAnalyticsFixtures,
	...webAnalyticsAiFixtures,
	...securityTelemetryFixtures,
	...cloudResourceFixtures,
	...userActivityFixtures,

	// Traces sidebar (query-engine runtime); the pipe fixtures cover the raw-only route.
	{
		module: "errors",
		name: "tracesFacetsQuery",
		label: "rollup",
		compile: () => CH.compileUnionUnsafe(CH.tracesFacetsQuery({ serviceNames: ["api"] }), window),
	},
	{
		module: "errors",
		name: "tracesDurationStatsQuery",
		label: "rollup",
		compile: () => CH.compileUnsafe(CH.tracesDurationStatsQuery({ serviceNames: ["api"] }), window),
	},

	// Error fixtures reached through ErrorsService, v2 telemetry, and observability.
	{
		// telemetry.http.ts v2GetSpan, and the read below on a warehouse under migration 0085.
		module: "errors",
		name: "spanDetailQuery",
		label: "default",
		compile: () =>
			CH.compileUnsafe(CH.spanDetailQuery({ traceId: TRACE_ID, spanId: SPAN_ID }), { orgId: ORG_ID }),
	},
	{
		// query-engine.http.ts spanDetail / observability/span-detail.ts
		module: "errors",
		name: "spanDetailQuery",
		label: "narrowByTime",
		compile: () =>
			CH.compileUnsafe(
				CH.spanDetailQuery({
					traceId: TRACE_ID,
					spanId: SPAN_ID,
					narrowByTime: true,
					fidelity: true,
				}),
				window,
			),
	},
	{
		// dashboard-reads spanHierarchy / inspect-trace, counting a trace past the span cap
		module: "errors",
		name: "traceSpanCountQuery",
		label: "default",
		compile: () => viaRegistry(Queries.spanHierarchyCount, { traceId: TRACE_ID }),
	},
	{
		module: "errors",
		name: "traceSpanCountQuery",
		label: "narrowByTime",
		compile: () =>
			viaRegistry(Queries.spanHierarchyCount, {
				traceId: TRACE_ID,
				startTime: START_TIME,
				endTime: END_TIME,
			}),
	},
	{
		// query-engine.http.ts traceSpanEvents, the trace timeline's event markers
		module: "errors",
		name: "spanEventsByTraceQuery",
		label: "default",
		compile: () => CH.compileUnsafe(CH.spanEventsByTraceQuery({ traceId: TRACE_ID }), window),
	},
	{
		// inspect-trace: per-span event counts, first exception and sampling weight
		module: "errors",
		name: "traceSpanSignalsQuery",
		label: "default",
		compile: () => CH.compileUnsafe(CH.traceSpanSignalsQuery({ traceId: TRACE_ID }), { orgId: ORG_ID }),
	},
	{
		module: "errors",
		name: "traceSpanSignalsQuery",
		label: "narrowByTime",
		compile: () =>
			CH.compileUnsafe(CH.traceSpanSignalsQuery({ traceId: TRACE_ID, narrowByTime: true }), window),
	},
	{
		// ErrorsService errorIssuesScan (the scheduled sweep)
		module: "errors",
		name: "errorIssuesQuery",
		label: "scan",
		compile: () => CH.compileUnsafe(CH.errorIssuesQuery({ limit: 500 }), window),
	},
	{
		// ErrorsService steady-state cursor window over the compact minute rollup.
		module: "errors",
		name: "errorTickIssuesQuery",
		label: "cursor-window",
		compile: () => CH.compileUnsafe(CH.errorTickIssuesQuery(), window),
	},
	{
		// ErrorsService one-time cursor bootstrap from retained canonical events.
		module: "errors",
		name: "errorTickBootstrapIssuesQuery",
		label: "bootstrap-window",
		compile: () => CH.compileUnsafe(CH.errorTickBootstrapIssuesQuery(), window),
	},
	{
		// ErrorsService cursor recovery for an org that was not being scanned.
		module: "errors",
		name: "errorTickFirstErrorMinuteQuery",
		label: "first-error-minute",
		compile: () => CH.compileUnsafe(CH.errorTickFirstErrorMinuteQuery(), window),
	},
	{
		// ErrorsService triggering-environment lookup for fingerprints firing in a tick window.
		module: "errors",
		name: "errorTickEnvironmentsQuery",
		label: "fingerprints",
		compile: () =>
			CH.compileUnsafe(
				CH.errorTickEnvironmentsQuery({ fingerprintHashes: ["11640393269246331608"] }),
				window,
			),
	},
	{
		// ErrorsService errorIssueEnvFingerprints
		module: "errors",
		name: "errorFingerprintsQuery",
		label: "envFiltered",
		compile: () =>
			CH.compileUnsafe(
				CH.errorFingerprintsQuery({ services: ["api"], deploymentEnvs: ["production"] }),
				window,
			),
	},
	{
		module: "errors",
		name: "errorIssueTimeseriesQuery",
		label: "default",
		compile: () =>
			CH.compileUnsafe(CH.errorIssueTimeseriesQuery({ fingerprintHashes: [FINGERPRINT] }), {
				...window,
				bucketSeconds: 300,
			}),
	},
	{
		// ErrorsService tick: the v3 hash of each scanned fingerprint a version bump re-keyed.
		module: "errors",
		name: "errorFingerprintLineageQuery",
		label: "default",
		compile: () =>
			CH.compileUnsafe(CH.errorFingerprintLineageQuery({ fingerprintHashes: [FINGERPRINT] }), window),
	},
	{
		// ErrorsService tick: one sample per new fingerprint, for its grouping key.
		module: "errors",
		name: "errorGroupingSamplesQuery",
		label: "default",
		sampleValues: { traceId: TRACE_ID, spanId: SPAN_ID },
		compile: () =>
			CH.compileUnsafe(CH.errorGroupingSamplesQuery({ fingerprintHashes: [FINGERPRINT] }), window),
	},
	{
		// ErrorsService tick: the spans behind those samples (span name, maple.fingerprint).
		module: "errors",
		name: "errorGroupingSpansQuery",
		label: "default",
		sampleValues: { traceId: TRACE_ID, spanId: SPAN_ID },
		compile: () =>
			CH.compileUnsafe(
				CH.errorGroupingSpansQuery({
					serviceNames: ["api"],
					traceIds: [TRACE_ID],
					spanIds: [SPAN_ID],
				}),
				window,
			),
	},
	{
		module: "errors",
		name: "errorsSparkQuery",
		label: "default",
		compile: () =>
			CH.compileUnsafe(CH.errorsSparkQuery({ fingerprintHashes: [FINGERPRINT] }), {
				...window,
				bucketSeconds: 300,
			}),
	},
	{
		module: "errors",
		name: "errorIssueSampleTracesQuery",
		label: "default",
		compile: () =>
			CH.compileUnsafe(CH.errorIssueSampleTracesQuery({ fingerprintHashes: [FINGERPRINT], limit: 5 }), {
				...window,
			}),
		// TraceId/SpanId decode through their branded schemas (minLength 1), which
		// the synthetic row's "" would fail.
		sampleValues: { traceId: "0af7651916cd43dd8448eb211c80319c", spanId: "b7ad6b7169203331" },
	},
	{
		module: "errors",
		name: "errorIssueLatestStacktraceQuery",
		label: "default",
		compile: () =>
			CH.compileUnsafe(CH.errorIssueLatestStacktraceQuery({ fingerprintHashes: [FINGERPRINT] }), {
				...window,
			}),
	},
	{
		module: "errors",
		name: "errorIssueEnvironmentsQuery",
		label: "default",
		compile: () =>
			CH.compileUnsafe(CH.errorIssueEnvironmentsQuery({ fingerprintHashes: [FINGERPRINT] }), {
				...window,
			}),
	},
	{
		// FixVerificationTickService — the post-merge occurrence split that decides
		// whether a merged fix actually stopped the error.
		module: "errors",
		name: "errorIssueVersionsSinceQuery",
		label: "default",
		compile: () =>
			CH.compileUnsafe(CH.errorIssueVersionsSinceQuery({ fingerprintHashes: [FINGERPRINT] }), {
				...window,
			}),
	},
	{
		// error_detail (MCP): a fingerprint's volume and identity, and the window anchor.
		module: "errors",
		name: "errorFingerprintSummaryQuery",
		label: "default",
		compile: () =>
			CH.compileUnsafe(CH.errorFingerprintSummaryQuery({ fingerprintHash: FINGERPRINT }), window),
	},
	{
		// error_detail (MCP): a fingerprint's occurrences that have no span to sample a trace by.
		module: "errors",
		name: "errorDetailSpanlessOccurrencesQuery",
		label: "default",
		compile: () =>
			CH.compileUnsafe(
				CH.errorDetailSpanlessOccurrencesQuery({ fingerprintHash: FINGERPRINT }),
				window,
			),
	},
	{
		// error_detail (MCP): other fingerprints raised inside the sampled traces.
		module: "errors",
		name: "errorCooccurringFingerprintsQuery",
		label: "default",
		compile: () =>
			CH.compileUnsafe(
				CH.errorCooccurringFingerprintsQuery({
					fingerprintHash: FINGERPRINT,
					traceIds: ["0af7651916cd43dd8448eb211c80319c"],
				}),
				window,
			),
	},
	{
		// find_errors / list_error_issues (MCP): labels for exception-less fingerprints.
		module: "errors",
		name: "errorFingerprintOccurrencesQuery",
		label: "default",
		compile: () =>
			CH.compileUnsafe(
				CH.errorFingerprintOccurrencesQuery({ fingerprintHashes: [FINGERPRINT] }),
				window,
			),
		// The branded TraceId/SpanId columns reject the synthetic "" the sweep would use.
		sampleValues: { traceId: "0af7651916cd43dd8448eb211c80319c", spanId: "b7ad6b7169203331" },
	},
	{
		module: "errors",
		name: "errorOccurrenceSpansQuery",
		label: "default",
		compile: () =>
			CH.compileUnsafe(
				CH.errorOccurrenceSpansQuery({
					traceIds: ["0af7651916cd43dd8448eb211c80319c"],
					spanIds: ["b7ad6b7169203331"],
				}),
				window,
			),
	},
	{
		// find_errors (MCP): every occurrence in the window, beyond the top-N rows.
		module: "errors",
		name: "errorsWindowTotalsQuery",
		label: "default",
		compile: () => CH.compileUnsafe(CH.errorsWindowTotalsQuery({}), window),
	},

	// Service-operation splice across raw, minutely, and hourly sources.
	{
		// registry/queries.ts: service detail "Operations" tab.
		module: "service-operations",
		name: "serviceOperationsSummaryQuery",
		label: "default",
		compile: () =>
			CH.compileUnsafe(CH.serviceOperationsSummaryQuery({ serviceName: "api", limit: 50 }), window),
	},
	{
		// Env filter exercises the extra predicate on every tier of the splice.
		module: "service-operations",
		name: "serviceOperationsSummaryQuery",
		label: "envFiltered",
		compile: () =>
			CH.compileUnsafe(
				CH.serviceOperationsSummaryQuery({
					serviceName: "api",
					environments: ["production"],
					limit: 50,
				}),
				window,
			),
	},
	{
		// routes/internal/query-engine.http.ts — service detail "API" tab. Same
		// splice as the Operations fixture with the HTTP-endpoint predicate on
		// every tier, so the sweep validates the filtered form separately.
		module: "service-endpoints",
		name: "serviceEndpointsSummaryQuery",
		label: "default",
		compile: () =>
			CH.compileUnsafe(CH.serviceEndpointsSummaryQuery({ serviceName: "api", limit: 50 }), window),
	},
	{
		module: "service-endpoints",
		name: "serviceEndpointsSummaryQuery",
		label: "envFiltered",
		compile: () =>
			CH.compileUnsafe(
				CH.serviceEndpointsSummaryQuery({
					serviceName: "api",
					environments: ["production"],
					limit: 50,
				}),
				window,
			),
	},
	{
		module: "service-operations",
		name: "serviceOperationsTimeseriesQuery",
		label: "default",
		compile: () =>
			CH.compileUnsafe(
				CH.serviceOperationsTimeseriesQuery({
					serviceName: "api",
					spanNames: ["GET /v2/services", "POST /v2/alerts"],
				}),
				{ ...window, bucketSeconds: 300 },
			),
	},

	// Service API tab — routes/internal/query-engine.http.ts. Totals and timeseries
	// run the operations splice with migration 0048's HTTP measures; the raw tier
	// is the per-org fallback when the rollups or those columns are absent.
	{
		module: "service-api",
		name: "serviceEndpointsWithHttpQuery",
		label: "default",
		compile: () =>
			CH.compileUnsafe(CH.serviceEndpointsWithHttpQuery({ serviceName: "api", limit: 50 }), window, {
				rowSchema: CH.serviceEndpointsWithHttpRowSchema,
			}),
	},
	{
		module: "service-api",
		name: "serviceApiTotalsQuery",
		label: "default",
		compile: () =>
			CH.compileUnsafe(
				CH.serviceApiTotalsQuery({ serviceName: "api", environments: ["production"] }),
				window,
				{
					rowSchema: CH.serviceApiTotalsRowSchema,
				},
			),
	},
	{
		module: "service-api",
		name: "serviceApiTotalsQuery",
		label: "rawTier",
		compile: () =>
			CH.compileUnsafe(CH.serviceApiTotalsQuery({ serviceName: "api", tiers: "raw" }), window, {
				rowSchema: CH.serviceApiTotalsRowSchema,
			}),
	},
	{
		module: "service-api",
		name: "serviceApiTimeseriesQuery",
		label: "mergedSubHour",
		compile: () =>
			CH.compileUnsafe(
				CH.serviceApiTimeseriesQuery({ serviceName: "api", bucketSeconds: 300 }),
				{ ...window, bucketSeconds: 300 },
				{ rowSchema: CH.serviceApiTimeseriesRowSchema },
			),
	},
	{
		module: "service-api",
		name: "serviceApiTimeseriesQuery",
		label: "perEndpointHourly",
		compile: () =>
			CH.compileUnsafe(
				CH.serviceApiTimeseriesQuery({
					serviceName: "api",
					bucketSeconds: 3600,
					spanNames: ["GET /v2/services", "POST /v2/alerts"],
				}),
				{ ...window, bucketSeconds: 3600 },
				{ rowSchema: CH.serviceApiTimeseriesRowSchema },
			),
	},
	{
		module: "service-api",
		name: "serviceApiTimeseriesQuery",
		label: "rawTier",
		compile: () =>
			CH.compileUnsafe(
				CH.serviceApiTimeseriesQuery({ serviceName: "api", bucketSeconds: 300, tiers: "raw" }),
				{ ...window, bucketSeconds: 300 },
				{ rowSchema: CH.serviceApiTimeseriesRowSchema },
			),
	},
	// Endpoint detail — one hour-grain tier off service_endpoint_details_hourly.
	{
		module: "service-endpoint-details",
		name: "serviceEndpointStatusBreakdownQuery",
		label: "allEndpoints",
		compile: () =>
			CH.compileUnsafe(CH.serviceEndpointStatusBreakdownQuery({ serviceName: "api" }), window, {
				rowSchema: CH.serviceEndpointStatusBreakdownRowSchema,
			}),
	},
	{
		module: "service-endpoint-details",
		name: "serviceEndpointStatusBreakdownQuery",
		label: "oneEndpoint",
		compile: () =>
			CH.compileUnsafe(
				CH.serviceEndpointStatusBreakdownQuery({
					serviceName: "api",
					environments: ["production"],
					spanName: "GET /v2/services",
				}),
				window,
				{ rowSchema: CH.serviceEndpointStatusBreakdownRowSchema },
			),
	},
	{
		module: "service-endpoint-details",
		name: "serviceEndpointDistributionQuery",
		label: "default",
		compile: () =>
			CH.compileUnsafe(
				CH.serviceEndpointDistributionQuery({ serviceName: "api", spanName: "GET /v2/services" }),
				window,
				{ rowSchema: CH.serviceEndpointDistributionRowSchema },
			),
	},
	{
		module: "service-endpoint-details",
		name: "serviceEndpointSlowestQuery",
		label: "default",
		compile: () =>
			CH.compileUnsafe(
				CH.serviceEndpointSlowestQuery({ serviceName: "api", spanName: "GET /v2/services" }),
				window,
				{ rowSchema: CH.serviceEndpointSlowestRowSchema },
			),
	},

	// routes/internal/query-engine.http.ts `releasesList`. Same splice as the
	// services list, grouped one level finer (per commit).
	{
		module: "releases",
		name: "releasesListQuery",
		label: "default",
		compile: () =>
			CH.compileUnsafe(
				CH.releasesListQuery({ environments: ["production"], serviceNames: ["api", "web"] }),
				window,
			),
	},
	{
		module: "releases",
		name: "releasesListQuery",
		label: "singleService",
		compile: () =>
			CH.compileUnsafe(
				CH.releasesListQuery({ serviceName: "api", environments: ["production"], limit: 100 }),
				window,
			),
	},
	// The services one commit reached: bounds a commit's deploy verification read.
	{
		module: "releases",
		name: "commitServicesQuery",
		label: "default",
		compile: () => CH.compileUnsafe(CH.commitServicesQuery("abc123"), window),
	},
	// Deploy verification: each deploy's first half hour against the half hour before it.
	{
		module: "releases",
		name: "releaseVerificationQuery",
		label: "default",
		compile: () =>
			CH.compileUnsafe(CH.releaseVerificationQuery({ serviceName: "api" }), {
				...window,
				deploysFrom: START_TIME,
			}),
	},
	// Dependency scanner: which commit each service runs, ranked by traffic.
	{
		module: "releases",
		name: "runningCommitsQuery",
		label: "default",
		compile: () => CH.compileUnsafe(CH.runningCommitsQuery(), window),
	},

	{
		module: "deployment-traffic",
		name: "deploymentTrafficQuery",
		label: "regionalRollout",
		compile: () =>
			CH.compileUnsafe(
				CH.deploymentTrafficQuery({
					environment: "production",
					region: "eu",
					targets: [
						{ service: "api", release: "a123456" },
						{ service: "web", release: "b123456" },
					],
				}),
				window,
			),
	},

	// MCP compare_periods uses a single statement for both windows.
	{
		module: "services",
		name: "servicePeriodQuery",
		label: "comparePeriods",
		compile: () =>
			runCompile(
				CH.compilePeriodCompare(
					CH.servicePeriodQuery({ serviceName: "api", environments: ["production"] }),
					{
						orgId: ORG_ID,
						currentStart: START_TIME,
						currentEnd: END_TIME,
						previousStart: "2025-12-30 06:45:00",
						previousEnd: START_TIME,
					},
					CH.servicePeriodRowSchema,
				),
			),
	},
	// MCP service_deployments and since_deploy include service.version alongside revisions.
	{
		module: "releases",
		name: "serviceVersionsQuery",
		label: "minutePrecision",
		compile: () =>
			CH.compileUnsafe(CH.serviceVersionsQuery({ serviceName: "api", minutePrecision: true }), window, {
				rowSchema: CH.serviceVersionsRowSchema,
			}),
	},
	{
		module: "releases",
		name: "serviceVersionsQuery",
		label: "hourInterior",
		compile: () =>
			CH.compileUnsafe(
				CH.serviceVersionsQuery({ environments: ["production"], minutePrecision: false }),
				window,
				{ rowSchema: CH.serviceVersionsRowSchema },
			),
	},
	// Git comparisons only use revisions.
	{
		module: "releases",
		name: "serviceDeploymentsQuery",
		label: "minutePrecision",
		compile: () =>
			CH.compileUnsafe(
				CH.serviceDeploymentsQuery({ serviceName: "api", minutePrecision: true }),
				window,
			),
	},
	{
		module: "releases",
		name: "serviceDeploymentsQuery",
		label: "hourInterior",
		compile: () =>
			CH.compileUnsafe(
				CH.serviceDeploymentsQuery({ environments: ["production"], minutePrecision: false }),
				window,
			),
	},
	// backend-alerting smart-alert-card.ts: what a Maple AI Alerts chat card adds to the detector's number.
	{
		module: "smart-alert-context",
		name: "smartAlertSeriesQuery",
		label: "database",
		compile: () =>
			CH.compileUnsafe(
				CH.smartAlertSeriesQuery({ subject: "database", failures: "span", environment: "column" }),
				{ ...window, serviceName: "api" },
			),
	},
	{
		module: "smart-alert-context",
		name: "smartAlertContributorsQuery",
		label: "failingRoute",
		compile: () =>
			CH.compileUnsafe(
				CH.smartAlertContributorsQuery({
					subject: "requests",
					failures: "http",
					environment: "column",
					rankBy: "failing",
					target: { kind: "route", hash: "123" },
				}),
				{ ...window, serviceName: "api", alertFrom: window.startTime, slowNs: 85_500_000 },
			),
	},
	{
		module: "ci-runs",
		name: "ciRunsQuery",
		label: "allRuns",
		compile: () => CH.compileUnsafe(CH.ciRunsQuery({}), window),
	},
	{
		module: "ci-runs",
		name: "ciRunsQuery",
		label: "filtered",
		compile: () =>
			CH.compileUnsafe(
				CH.ciRunsQuery({
					pipeline: "CI",
					repository: "api",
					branch: "main",
					result: "failure",
					limit: 50,
				}),
				window,
			),
	},
	{
		module: "ci-runs",
		name: "ciFailedJobsQuery",
		label: "default",
		compile: () => CH.compileUnsafe(CH.ciFailedJobsQuery({ traceIds: ["abc123"] }), window),
	},
	{
		module: "ci-runs",
		name: "ciRunsQuery",
		label: "pageAfterCursor",
		compile: () =>
			CH.compileUnsafe(
				CH.ciRunsQuery({
					ranOnly: true,
					before: { startedAt: START_UTC, traceId: "abc123" },
					limit: 51,
				}),
				{ ...window, beforeStartedAt: START_UTC, beforeTraceId: "abc123" },
			),
	},
	{
		module: "ci-runs",
		name: "ciRunTotalsQuery",
		label: "allWorkflows",
		compile: () => CH.compileUnsafe(CH.ciRunTotalsQuery({}), window),
	},
	{
		module: "mcp",
		name: "mcpServicesQuery",
		label: "default",
		compile: () => CH.compileUnsafe(CH.mcpServicesQuery(), window),
	},
	{
		module: "mcp",
		name: "mcpFirstSeenQuery",
		label: "default",
		compile: () => CH.compileUnsafe(CH.mcpFirstSeenQuery(), { ...window, serviceName: "maple-ai" }),
	},
	{
		module: "mcp",
		name: "mcpToolErrorsQuery",
		label: "searched",
		compile: () =>
			CH.compileUnsafe(CH.mcpToolErrorsQuery({ search: "sql" }), {
				...window,
				serviceName: "maple-ai",
			}),
	},
	{
		module: "mcp",
		name: "mcpServerStatsQuery",
		label: "twoServers",
		compile: () => CH.compileUnsafe(CH.mcpServerStatsQuery(["maple-ai", "docs-mcp"]), window),
	},
	{
		module: "mcp",
		name: "mcpServerSparkQuery",
		label: "hourly",
		compile: () =>
			CH.compileUnsafe(CH.mcpServerSparkQuery(["maple-ai"]), { ...window, bucketSeconds: 3_600 }),
	},
	{
		module: "mcp",
		name: "mcpServerClientsQuery",
		label: "default",
		compile: () => CH.compileUnsafe(CH.mcpServerClientsQuery(["maple-ai"]), window),
	},
	{
		module: "mcp",
		name: "mcpClientsQuery",
		label: "filtered",
		compile: () =>
			CH.compileUnsafe(CH.mcpClientsQuery({ search: "sql", kind: "agent", failingOnly: true }), {
				...window,
				serviceName: "maple-ai",
			}),
	},
	{
		module: "mcp",
		name: "mcpClientReachQuery",
		label: "filtered",
		compile: () =>
			CH.compileUnsafe(CH.mcpClientReachQuery({ kind: "agent" }), {
				...window,
				serviceName: "maple-ai",
			}),
	},
	{
		module: "mcp",
		name: "mcpSpanSummaryQuery",
		label: "default",
		compile: () => CH.compileUnsafe(CH.mcpSpanSummaryQuery(), { ...window, serviceName: "maple-ai" }),
	},
	{
		module: "mcp",
		name: "mcpClientInfoQuery",
		label: "default",
		compile: () => CH.compileUnsafe(CH.mcpClientInfoQuery(), { ...window, serviceName: "maple-ai" }),
	},
	{
		module: "mcp",
		name: "mcpMethodsQuery",
		label: "default",
		compile: () => CH.compileUnsafe(CH.mcpMethodsQuery(), { ...window, serviceName: "maple-ai" }),
	},
	{
		module: "mcp",
		name: "mcpCallTotalsQuery",
		label: "filtered",
		compile: () =>
			CH.compileUnsafe(CH.mcpCallTotalsQuery({ client: "Claude Code", failingOnly: true }), {
				...window,
				serviceName: "maple-ai",
			}),
	},
	{
		module: "mcp",
		name: "mcpCallSeriesQuery",
		label: "hourly",
		compile: () =>
			CH.compileUnsafe(CH.mcpCallSeriesQuery(), {
				...window,
				serviceName: "maple-ai",
				bucketSeconds: 3_600,
			}),
	},
	{
		module: "mcp",
		name: "mcpErrorSeriesQuery",
		label: "hourly",
		compile: () =>
			CH.compileUnsafe(CH.mcpErrorSeriesQuery(), {
				...window,
				serviceName: "maple-ai",
				bucketSeconds: 3_600,
			}),
	},
	{
		module: "mcp",
		name: "mcpCallSplitSeriesQuery",
		label: "byClient",
		compile: () =>
			CH.compileUnsafe(CH.mcpCallSplitSeriesQuery("client", { tool: "run_sql" }), {
				...window,
				serviceName: "maple-ai",
				bucketSeconds: 3_600,
			}),
	},
	{
		module: "mcp",
		name: "mcpToolStatsQuery",
		label: "default",
		compile: () => CH.compileUnsafe(CH.mcpToolStatsQuery(), { ...window, serviceName: "maple-ai" }),
	},
	{
		module: "mcp",
		name: "mcpErrorGroupsQuery",
		label: "oneTool",
		compile: () =>
			CH.compileUnsafe(CH.mcpErrorGroupsQuery({ tool: "run_sql" }), {
				...window,
				serviceName: "maple-ai",
			}),
	},
	{
		module: "mcp",
		name: "mcpErrorTrendQuery",
		label: "oneTool",
		compile: () =>
			CH.compileUnsafe(CH.mcpErrorTrendQuery({ tool: "run_sql" }, ["", "Query error"]), {
				...window,
				serviceName: "maple-ai",
				bucketSeconds: 3_600,
			}),
	},
	{
		module: "mcp",
		name: "mcpCallListQuery",
		label: "slowest",
		compile: () =>
			CH.compileUnsafe(CH.mcpCallListQuery("slowest", { tool: "run_sql" }), {
				...window,
				serviceName: "maple-ai",
			}),
	},
	{
		module: "mcp",
		name: "mcpCallListQuery",
		label: "failed",
		compile: () =>
			CH.compileUnsafe(CH.mcpCallListQuery("failed", { tool: "run_sql" }), {
				...window,
				serviceName: "maple-ai",
			}),
	},
	{
		module: "mcp",
		name: "mcpSessionListQuery",
		label: "failingAgents",
		compile: () =>
			CH.compileUnsafe(CH.mcpSessionListQuery({ kind: "agent", search: "7f3c", failingOnly: true }), {
				...window,
				serviceName: "maple-ai",
			}),
	},
	{
		module: "mcp",
		name: "mcpSessionListQuery",
		label: "oneUser",
		compile: () =>
			CH.compileUnsafe(CH.mcpSessionListQuery({ user: "user_42" }, 100), {
				...window,
				serviceName: "maple-ai",
			}),
	},
	{
		module: "mcp",
		name: "mcpUserActivityQuery",
		label: "userPage",
		compile: () =>
			CH.compileUnsafe(CH.mcpUserActivityQuery({ user: "user_42" }, 5_001), {
				...window,
				serviceName: "maple-ai",
			}),
	},
	{
		module: "mcp",
		name: "mcpServersSessionListQuery",
		label: "userPage",
		compile: () =>
			CH.compileUnsafe(
				CH.mcpServersSessionListQuery(["maple-ai", "docs-mcp"], {
					user: "user_42",
					namespaces: ["platform"],
				}),
				window,
			),
	},
	{
		module: "mcp",
		name: "mcpServersUserActivityQuery",
		label: "userPage",
		compile: () =>
			CH.compileUnsafe(
				CH.mcpServersUserActivityQuery(["maple-ai", "docs-mcp"], { user: "user_42" }, 5_000),
				window,
			),
	},
	{
		module: "mcp",
		name: "mcpSessionTotalsQuery",
		label: "default",
		compile: () => CH.compileUnsafe(CH.mcpSessionTotalsQuery(), { ...window, serviceName: "maple-ai" }),
	},
	{
		module: "mcp",
		name: "mcpSessionRequestsQuery",
		label: "default",
		compile: () =>
			CH.compileUnsafe(CH.mcpSessionRequestsQuery(), {
				...window,
				serviceName: "maple-ai",
				sessionId: "7f3c9a2e",
			}),
	},
	{
		module: "mcp",
		name: "mcpUserSessionRequestsQuery",
		label: "default",
		compile: () =>
			CH.compileUnsafe(CH.mcpUserSessionRequestsQuery(), {
				...window,
				serviceName: "maple-ai",
				userId: "user_2abc",
				client: "Claude Code",
			}),
	},
	{
		module: "users",
		name: "usersListQuery",
		label: "unscoped",
		compile: () => CH.compileUnsafe(CH.usersListQuery(USERS_SCOPE), window),
	},
	{
		module: "users",
		name: "usersListQuery",
		label: "namespaceFiltered",
		compile: () =>
			CH.compileUnsafe(
				CH.usersListQuery(USERS_NAMESPACE_SCOPE, {
					search: "ada",
					hasErrors: true,
					hasReplay: true,
					groups: ["acme"],
				}),
				window,
			),
	},
	{
		module: "users",
		name: "usersListQuery",
		label: "activityRollup",
		compile: () =>
			CH.compileUnsafe(CH.usersListQuery({ ...USERS_NAMESPACE_SCOPE, activityRollup: true }), window),
	},
	{
		module: "users",
		name: "usersListQuery",
		label: "requestChannels",
		compile: () =>
			CH.compileUnsafe(
				CH.usersListQuery({ ...USERS_SCOPE, activityRollup: true, requestChannels: true }),
				window,
			),
	},
	{
		module: "users",
		name: "usersListQuery",
		label: "recentFloorBound",
		compile: () =>
			CH.compileUnsafe(
				CH.usersListQuery({ ...USERS_SCOPE, activityRollup: true }, {}, 201, {
					since: "2026-01-01 23:40:00.000000000",
				}),
				window,
			),
	},
	{
		module: "users",
		name: "usersListQuery",
		label: "matchingBound",
		compile: () =>
			CH.compileUnsafe(
				CH.usersListQuery(
					{ ...USERS_SCOPE, activityRollup: true },
					{ hasErrors: true, hasReplay: true },
					201,
					{ matching: true },
				),
				window,
			),
	},
	{
		module: "users",
		name: "usersRecentFloorQuery",
		label: "default",
		compile: () =>
			CH.compileUnsafe(
				CH.usersRecentFloorQuery({ ...USERS_SCOPE, activityRollup: true }, {}, 20_000),
				window,
			),
	},
	{
		module: "users",
		name: "usersMatchingCountQuery",
		label: "default",
		compile: () =>
			CH.compileUnsafe(
				CH.usersMatchingCountQuery({ ...USERS_SCOPE, activityRollup: true }, { hasErrors: true }),
				window,
			),
	},
	{
		module: "users",
		name: "usersFacetsQuery",
		label: "default",
		compile: () => CH.compileUnionUnsafe(CH.usersFacetsQuery(USERS_NAMESPACE_SCOPE, USERS_SCOPE), window),
	},
	{
		module: "users",
		name: "usersMcpNamesQuery",
		label: "default",
		compile: () => CH.compileUnsafe(CH.usersMcpNamesQuery(["maple-ai"], ["user_42", "user_43"]), window),
	},
	{
		module: "users",
		name: "usersGroupsQuery",
		label: "default",
		compile: () =>
			CH.compileUnsafe(CH.usersGroupsQuery({ ...USERS_SCOPE, activityRollup: true }), {
				...window,
				activeSince: START_TIME,
			}),
	},
	{
		module: "users",
		name: "usersGroupNamesQuery",
		label: "default",
		compile: () => CH.compileUnsafe(CH.usersGroupNamesQuery(["grp_acme", "grp_globex"]), window),
	},
	{
		module: "users",
		name: "usersMcpNameSearchQuery",
		label: "default",
		compile: () => CH.compileUnsafe(CH.usersMcpNameSearchQuery(["maple-ai"], "ada"), window),
	},
	{
		module: "users",
		name: "usersFacetsQuery",
		label: "pinned",
		compile: () => CH.compileUnionUnsafe(CH.usersFacetsQuery(USERS_NAMESPACE_SCOPE), window),
	},
	{
		module: "users",
		name: "usersSummaryQuery",
		label: "default",
		compile: () =>
			CH.compileUnsafe(CH.usersSummaryQuery(USERS_SCOPE), { ...window, activeSince: START_TIME }),
	},
	{
		module: "users",
		name: "usersAnonymousVisitorsQuery",
		label: "default",
		compile: () => CH.compileUnsafe(CH.usersAnonymousVisitorsQuery(USERS_NAMESPACE_SCOPE), window),
	},
	{
		module: "users",
		name: "usersServiceNamespacesQuery",
		label: "default",
		compile: () => CH.compileUnsafe(CH.usersServiceNamespacesQuery(), window),
	},
	{
		module: "users",
		name: "userReplayProfileQuery",
		label: "namespaceFiltered",
		compile: () =>
			CH.compileUnsafe(CH.userReplayProfileQuery(USERS_NAMESPACE_SCOPE), {
				...window,
				userId: "user_42",
			}),
	},
	{
		module: "users",
		name: "userDevicesQuery",
		label: "default",
		compile: () => CH.compileUnsafe(CH.userDevicesQuery(USERS_SCOPE), { ...window, userId: "user_42" }),
	},
	{
		module: "users",
		name: "userEventDaysQuery",
		label: "default",
		compile: () => CH.compileUnsafe(CH.userEventDaysQuery(USERS_SCOPE), { ...window, userId: "user_42" }),
	},
	{
		module: "users",
		name: "userEventsSummaryQuery",
		label: "default",
		compile: () =>
			CH.compileUnsafe(CH.userEventsSummaryQuery(USERS_SCOPE), { ...window, userId: "user_42" }),
	},
	{
		module: "users",
		name: "userEventsQuery",
		label: "namespaceFiltered",
		compile: () =>
			CH.compileUnsafe(CH.userEventsQuery(USERS_NAMESPACE_SCOPE), { ...window, userId: "user_42" }),
	},
	{
		module: "users",
		name: "userMcpSummaryQuery",
		label: "default",
		compile: () =>
			CH.compileUnsafe(CH.userMcpSummaryQuery(USERS_SCOPE), { ...window, userId: "user_42" }),
	},
	{
		module: "users",
		name: "userServicesQuery",
		label: "default",
		compile: () => CH.compileUnsafe(CH.userServicesQuery(USERS_SCOPE), { ...window, userId: "user_42" }),
	},
	{
		module: "users",
		name: "userVisitorIdsQuery",
		label: "default",
		compile: () => CH.compileUnsafe(CH.userVisitorIdsQuery(), { ...window, userId: "user_42" }),
	},
	{
		module: "mcp",
		name: "mcpUserActivityQuery",
		label: "searchAgents",
		compile: () =>
			CH.compileUnsafe(CH.mcpUserActivityQuery({ kind: "agent", search: "ada" }), {
				...window,
				serviceName: "maple-ai",
			}),
	},
	{
		module: "mcp",
		name: "mcpUserActivityQuery",
		label: "oneUser",
		compile: () =>
			CH.compileUnsafe(CH.mcpUserActivityQuery({ user: "user_2abc", client: "Claude Code" }), {
				...window,
				serviceName: "maple-ai",
			}),
	},
	{
		module: "mcp",
		name: "mcpSessionActivityQuery",
		label: "default",
		compile: () =>
			CH.compileUnsafe(CH.mcpSessionActivityQuery(), {
				...window,
				serviceName: "maple-ai",
				bucketSeconds: 3_600,
			}),
	},
	{
		module: "ci-runs",
		name: "ciRunSeriesQuery",
		label: "sixHourly",
		compile: () => CH.compileUnsafe(CH.ciRunSeriesQuery({}), { ...window, bucketSeconds: 21_600 }),
	},
	{
		module: "ci-runs",
		name: "ciPipelineStatsQuery",
		label: "oneRepository",
		compile: () =>
			CH.compileUnsafe(
				CH.ciPipelineStatsQuery({ owner: "acme", repository: "api", pipeline: "CI" }),
				window,
			),
	},
	{
		module: "ci-runs",
		name: "ciJobStatsQuery",
		label: "allWorkflows",
		compile: () => CH.compileUnsafe(CH.ciJobStatsQuery({}), window),
	},
	{
		module: "ci-runs",
		name: "ciQueueTotalsQuery",
		label: "allWorkflows",
		compile: () => CH.compileUnsafe(CH.ciQueueTotalsQuery({}), window),
	},
	{
		module: "ci-runs",
		name: "ciActorStatsQuery",
		label: "allWorkflows",
		compile: () =>
			CH.compileUnsafe(
				CH.ciActorStatsQuery({
					defaultBranches: [{ owner: "acme", repository: "web", branch: "main" }],
				}),
				window,
			),
	},
	{
		module: "pr-review",
		name: "operationTrafficHourlyQuery",
		label: "allServices",
		compile: () => CH.compileUnsafe(CH.operationTrafficHourlyQuery({}), window),
	},
	{
		module: "pr-review",
		name: "operationTrafficMinutelyQuery",
		label: "servicesAndSpans",
		compile: () =>
			CH.compileUnsafe(
				CH.operationTrafficMinutelyQuery({ serviceNames: ["api"], spanNames: ["POST /checkout"] }),
				window,
			),
	},
	{
		module: "service-operations",
		name: "routeUsageQuery",
		label: "allServices",
		compile: () => CH.compileUnsafe(CH.routeUsageQuery({}), window),
	},
	{
		module: "service-operations",
		name: "routeUsageQuery",
		label: "searchStalest",
		compile: () =>
			CH.compileUnsafe(
				CH.routeUsageQuery({
					serviceName: "api",
					environments: ["production"],
					search: "/v1/",
					orderBy: "lastSeenAsc",
				}),
				window,
			),
	},
	{
		module: "liveness",
		name: "ingestFreshnessQuery",
		label: "default",
		compile: () => CH.compileUnionUnsafe(CH.ingestFreshnessQuery(), window),
	},
	{
		module: "liveness",
		name: "logsFreshnessQuery",
		label: "default",
		compile: () => CH.compileUnsafe(CH.logsFreshnessQuery(), window),
	},
	{
		module: "service-map",
		name: "dbQueryVolumeQuery",
		label: "allDatabases",
		compile: () => CH.compileUnsafe(CH.dbQueryVolumeQuery({}), window),
	},
	{
		module: "service-map",
		name: "dbQueryVolumeQuery",
		label: "scoped",
		compile: () =>
			CH.compileUnsafe(
				CH.dbQueryVolumeQuery({
					dbSystem: "postgresql",
					serviceName: "api",
					deploymentEnv: "production",
					limit: 20,
				}),
				window,
			),
	},

	// SourceUsageService: the sources list totals and one source's hourly chart.
	{
		module: "source-usage",
		name: "sourceUsageTotalsQuery",
		label: "default",
		compile: () => CH.compileUnsafe(CH.sourceUsageTotalsQuery(), window),
	},
	{
		module: "source-usage",
		name: "sourceUsageHourlyQuery",
		label: "default",
		compile: () =>
			CH.compileUnsafe(CH.sourceUsageHourlyQuery(), {
				...window,
				sourceId: "src_aXunrkWtzvXSkw9Z2smcft",
			}),
	},

	// AwsConnectionService.ingest: what one connection's metric stream stored.
	{
		module: "aws-ingest",
		name: "awsIngestQuery",
		label: "default",
		compile: () =>
			CH.compileUnsafe(CH.awsIngestQuery(), {
				...window,
				connectionId: "018f2b3c-4d5e-4f70-8192-a3b4c5d6e7f8",
			}),
	},

	// apps/cli `serviceHasTelemetry`: the `-s <name>` typo check.
	{
		module: "services",
		name: "servicePresenceQuery",
		label: "default",
		compile: () => CH.compileUnsafe(CH.servicePresenceQuery({ serviceName: "checkout" }), window),
	},

	// Service-catalog hourly-rollup splice.
	{
		// TelemetryReadService (packages/backend): the services list.
		module: "services",
		name: "serviceCatalogQuery",
		label: "default",
		compile: () => CH.compileUnsafe(CH.serviceCatalogQuery({ limit: 50 }), window),
	},
	{
		module: "services",
		name: "serviceCatalogQuery",
		label: "filtered",
		compile: () =>
			CH.compileUnsafe(
				CH.serviceCatalogQuery({
					serviceName: "api",
					deploymentEnvironment: "production",
					serviceNamespace: "backend",
					limit: 50,
				}),
				window,
			),
	},

	{
		// Sidebar presence gate — no params beyond the org + window, so one fixture
		// covers it. What the catalog is watching here is that it stays free of
		// aggregates: a `count()` would read the whole match set before LIMIT 1
		// could trim its single output row.
		module: "infra",
		name: "infraPresenceQuery",
		label: "default",
		compile: () => CH.compileUnionUnsafe(CH.infraPresenceQuery(), window),
	},

	// Infra gauge timeseries and facet unions.
	{
		module: "infra",
		name: "hostFilesystemsQuery",
		label: "default",
		compile: () => CH.compileUnsafe(CH.hostFilesystemsQuery({ hostName: "ip-10-0-1-42" }), window),
	},
	{
		// apps/api route `hostInfraTimeseries` filesystem metric: each mount's size beside its percent.
		module: "infra",
		name: "hostFilesystemTotalsQuery",
		label: "default",
		compile: () => CH.compileUnsafe(CH.hostFilesystemTotalsQuery({ hostName: "ip-10-0-1-42" }), window),
	},
	{
		// apps/api route `hostInfraTimeseries` filesystem metric.
		module: "infra",
		name: "hostFilesystemTimeseriesQuery",
		label: "default",
		compile: () =>
			CH.compileUnsafe(CH.hostFilesystemTimeseriesQuery({ hostName: "ip-10-0-1-42" }), {
				...window,
				bucketSeconds: 300,
			}),
	},
	{
		module: "infra",
		name: "hostGaugeTimeseriesQuery",
		label: "default",
		compile: () =>
			CH.compileUnsafe(
				CH.hostGaugeTimeseriesQuery({
					hostName: "ip-10-0-1-42",
					metricName: "system.cpu.utilization",
				}),
				{ ...window, bucketSeconds: 300 },
			),
	},
	{
		// `groupByAttributeKey` switches the projected column off the `lit("")` default.
		module: "infra",
		name: "hostGaugeTimeseriesQuery",
		label: "grouped",
		compile: () =>
			CH.compileUnsafe(
				CH.hostGaugeTimeseriesQuery({
					hostName: "ip-10-0-1-42",
					metricName: "system.cpu.utilization",
					groupByAttributeKey: "cpu",
				}),
				{ ...window, bucketSeconds: 300 },
			),
	},
	{
		module: "infra",
		name: "podRestartsQuery",
		label: "default",
		compile: () =>
			CH.compileUnsafe(
				CH.podRestartsQuery({
					workloadKind: "deployment",
					workloadName: "api",
					namespace: "backend",
				}),
				window,
			),
	},
	{
		// The pod list's shape: one page of pod names, every container on them.
		module: "infra",
		name: "podRestartsQuery",
		label: "podNames",
		compile: () =>
			CH.compileUnsafe(
				CH.podRestartsQuery({
					podNames: ["api-7d9f8b6c5-x2n4k", "worker-5c8d7f9b4-q7m2p"],
					limit: 500,
				}),
				window,
			),
	},
	{
		module: "infra",
		name: "podGaugeTimeseriesQuery",
		label: "default",
		compile: () =>
			CH.compileUnsafe(
				CH.podGaugeTimeseriesQuery({
					podName: "api-7d9f8b6c5-x2n4k",
					namespace: "backend",
					metricName: "k8s.pod.cpu.usage",
				}),
				{ ...window, bucketSeconds: 300 },
			),
	},
	{
		module: "infra",
		name: "listNodesQuery",
		label: "default",
		compile: () => CH.compileUnsafe(CH.listNodesQuery(), window),
	},
	{
		module: "infra",
		name: "nodeDetailSummaryQuery",
		label: "default",
		compile: () =>
			CH.compileUnsafe(CH.nodeDetailSummaryQuery({ nodeName: "ip-10-0-1-42.ec2.internal" }), window),
	},
	{
		module: "infra",
		name: "nodeGaugeTimeseriesQuery",
		label: "utilization",
		compile: () =>
			CH.compileUnsafe(
				CH.nodeGaugeTimeseriesQuery({
					nodeName: "ip-10-0-1-42.ec2.internal",
					metricName: "k8s.node.memory.working_set",
					capacityMetricName: "k8s.node.allocatable_memory",
				}),
				{ ...window, bucketSeconds: 300 },
			),
	},
	{
		module: "infra",
		name: "nodeGaugeTimeseriesQuery",
		label: "default",
		compile: () =>
			CH.compileUnsafe(
				CH.nodeGaugeTimeseriesQuery({
					nodeName: "ip-10-0-1-42.ec2.internal",
					metricName: "k8s.node.cpu.usage",
				}),
				{ ...window, bucketSeconds: 300 },
			),
	},
	{
		module: "infra",
		name: "workloadGaugeTimeseriesQuery",
		label: "default",
		compile: () =>
			CH.compileUnsafe(
				CH.workloadGaugeTimeseriesQuery({
					kind: "deployment",
					workloadName: "api",
					namespace: "backend",
					metricName: "k8s.pod.cpu.usage",
				}),
				{ ...window, bucketSeconds: 300 },
			),
	},
	{
		// `groupByPod` fans the workload series out per pod.
		module: "infra",
		name: "workloadGaugeTimeseriesQuery",
		label: "groupedByPod",
		compile: () =>
			CH.compileUnsafe(
				CH.workloadGaugeTimeseriesQuery({
					kind: "statefulset",
					workloadName: "clickhouse",
					namespace: "data",
					metricName: "k8s.pod.memory.usage",
					groupByPod: true,
				}),
				{ ...window, bucketSeconds: 300 },
			),
	},
	{
		module: "infra",
		name: "podFacetsQuery",
		label: "default",
		compile: () => CH.compileUnionUnsafe(CH.podFacetsQuery(), window),
	},
	{
		module: "infra",
		name: "nodeFacetsQuery",
		label: "default",
		compile: () => CH.compileUnionUnsafe(CH.nodeFacetsQuery(), window),
	},
	{
		module: "infra",
		name: "workloadFacetsQuery",
		label: "default",
		compile: () => CH.compileUnionUnsafe(CH.workloadFacetsQuery({ kind: "deployment" }), window),
	},

	// Containers (Docker) — list/summary/detail/timeseries/facets, mirrors the
	// /list-containers route family (routes/internal/query-engine.http.ts).
	{
		module: "containers",
		name: "listContainersQuery",
		label: "default",
		compile: () => CH.compileUnsafe(CH.listContainersQuery({}), window),
	},
	{
		module: "containers",
		name: "listContainersQuery",
		label: "filtered",
		compile: () =>
			CH.compileUnsafe(
				CH.listContainersQuery({
					search: "api",
					hostNames: ["ip-10-0-1-42"],
					images: ["ghcr.io/acme/api:1.4.2"],
					composeProjects: ["shop"],
					excludedContainerNames: ["buildkitd"],
					sortBy: "cpuPct",
					sortDir: "desc",
				}),
				window,
			),
	},
	{
		// `scope` switches on the wrapped-query WHERE over aggregates.
		module: "containers",
		name: "listContainersQuery",
		label: "scoped",
		compile: () => CH.compileUnsafe(CH.listContainersQuery({ scope: "saturated" }), window),
	},
	{
		module: "containers",
		name: "listContainersSummaryQuery",
		label: "default",
		compile: () => CH.compileUnsafe(CH.listContainersSummaryQuery({}), window),
	},
	{
		// explore_attributes with a service: the hourly key rollup has no ServiceName.
		module: "attribute-keys",
		name: "serviceScopedAttributeKeysQuery",
		label: "default",
		compile: () =>
			CH.compileUnsafe(CH.serviceScopedAttributeKeysQuery({ scope: "span" }), {
				...window,
				serviceName: "checkout",
			}),
	},
	{
		module: "attribute-keys",
		name: "serviceScopedAttributeValuesQuery",
		label: "default",
		compile: () =>
			CH.compileUnsafe(
				CH.serviceScopedAttributeValuesQuery({ scope: "resource", attributeKey: "k8s.pod.name" }),
				{ ...window, serviceName: "checkout" },
			),
	},
	// A signal's resource attributes: logs and metrics probe their own scope and fall back to the
	// trace-fed one where it is empty. Trace values are the `resource_attribute_values` pipe.
	...Arr.map(["traces", "logs", "metrics"] as const, (signal): BuilderFixture => ({
		module: "attribute-keys",
		name: "resourceAttributeKeysQuery",
		label: signal,
		compile: () => CH.compileUnsafe(CH.resourceAttributeKeysQuery({ signal, limit: 50 }), window),
	})),
	...Arr.map(["logs", "metrics"] as const, (signal): BuilderFixture => ({
		module: "attribute-keys",
		name: "resourceAttributeValuesQuery",
		label: signal,
		compile: () =>
			CH.compileUnsafe(CH.resourceAttributeValuesQuery({ attributeKey: "host.name", signal }), window),
	})),
	{
		module: "containers",
		name: "containerDetailSummaryQuery",
		label: "default",
		compile: () =>
			CH.compileUnsafe(
				CH.containerDetailSummaryQuery({ containerName: "api", hostName: "ip-10-0-1-42" }),
				window,
			),
	},
	{
		module: "containers",
		name: "containerCountersSummaryQuery",
		label: "default",
		compile: () =>
			CH.compileUnsafe(
				CH.containerCountersSummaryQuery({ containerName: "api", hostName: "ip-10-0-1-42" }),
				window,
			),
	},
	{
		// Percent gauges divide by 100 so chart scales match the pod pages.
		module: "containers",
		name: "containerGaugeTimeseriesQuery",
		label: "percent",
		compile: () =>
			CH.compileUnsafe(
				CH.containerGaugeTimeseriesQuery({
					containerName: "api",
					hostName: "ip-10-0-1-42",
					metricName: "container.cpu.utilization",
					divideBy: 100,
				}),
				{ ...window, bucketSeconds: 300 },
			),
	},
	{
		module: "containers",
		name: "containerGaugeTimeseriesQuery",
		label: "unscaled",
		compile: () =>
			CH.compileUnsafe(
				CH.containerGaugeTimeseriesQuery({ containerName: "api", metricName: "container.uptime" }),
				{ ...window, bucketSeconds: 300 },
			),
	},
	{
		// Network splits direction into metric names → multiIf series labels, reset-aware rates.
		module: "containers",
		name: "containerCounterRateTimeseriesQuery",
		label: "network",
		compile: () =>
			CH.compileUnsafe(
				CH.containerCounterRateTimeseriesQuery({
					containerName: "api",
					metricNames: [
						"container.network.io.usage.rx_bytes",
						"container.network.io.usage.tx_bytes",
					],
					metricLabels: [
						["container.network.io.usage.rx_bytes", "receive"],
						["container.network.io.usage.tx_bytes", "transmit"],
					],
				}),
				{ ...window, bucketSeconds: 300 },
			),
	},
	{
		// Sampled sums (memory bytes) average a bucket's samples instead of
		// adding them.
		module: "containers",
		name: "containerSumTimeseriesQuery",
		label: "memory-average",
		compile: () =>
			CH.compileUnsafe(
				CH.containerSumTimeseriesQuery({
					containerName: "api",
					metricNames: ["container.memory.usage.total"],
					average: true,
				}),
				{ ...window, bucketSeconds: 300 },
			),
	},
	{
		// Block IO groups by the `operation` datapoint attribute, reset-aware rates.
		module: "containers",
		name: "containerCounterRateTimeseriesQuery",
		label: "blockio",
		compile: () =>
			CH.compileUnsafe(
				CH.containerCounterRateTimeseriesQuery({
					containerName: "api",
					metricNames: ["container.blockio.io_service_bytes_recursive"],
					groupByAttributeKey: "operation",
				}),
				{ ...window, bucketSeconds: 300 },
			),
	},
	{
		module: "containers",
		name: "containerFacetsQuery",
		label: "default",
		compile: () => CH.compileUnionUnsafe(CH.containerFacetsQuery(), window),
	},

	// ----- service-map: the parent⋈child span join and its two projections.
	// ----- The rollup's rows are `ingest`ed into service_map_edges_hourly
	// ----- verbatim, so these must reach the ClickHouse DESCRIBE sweep.
	{
		// Mirrors ServiceMapRollupService's per-hour call (service-map-rollup.ts).
		module: "service-map",
		name: "serviceMapEdgeJoinQuery",
		label: "rollup-hour",
		compile: () =>
			CH.compileUnsafe(
				CH.serviceMapEdgeJoinQuery({
					rangeStart: CH.toDateTime(utcSecondsParam("hourStart")),
					rangeEnd: CH.toDateTime(utcSecondsParam("hourEnd")),
				}).format("JSON"),
				{ orgId: ORG_ID, hourStart: START_TIME, hourEnd: END_TIME },
			),
		sampleValues: { OrgId: ORG_ID },
	},
	{
		// The service-scoped variant pushes the filter into the parent subquery.
		module: "service-map",
		name: "serviceMapEdgeJoinQuery",
		label: "scoped-to-service",
		compile: () =>
			CH.compileUnsafe(
				CH.serviceMapEdgeJoinQuery({
					rangeStart: CH.toDateTime(utcSecondsParam("hourStart")),
					rangeEnd: CH.toDateTime(utcSecondsParam("hourEnd")),
					deploymentEnv: "production",
					parentServiceName: "web",
				}).format("JSON"),
				{ orgId: ORG_ID, hourStart: START_TIME, hourEnd: END_TIME },
			),
		sampleValues: { OrgId: ORG_ID },
	},
	{
		module: "service-map-rollup",
		name: "serviceMapEdgesRollupSQL",
		label: "default",
		compile: () =>
			runCompile(
				CH.serviceMapEdgesRollupSQL({ orgId: ORG_ID, hourStart: START_TIME, hourEnd: END_TIME }),
			),
		sampleValues: { OrgId: ORG_ID },
	},
	{
		module: "service-map-rollup",
		name: "serviceMapEdgesExistingHoursSQL",
		label: "default",
		compile: () => runCompile(CH.serviceMapEdgesExistingHoursSQL(window)),
	},
	{
		module: "service-map-rollup",
		name: "serviceMapResolutionsExistingHoursSQL",
		label: "default",
		compile: () => runCompile(CH.serviceMapResolutionsExistingHoursSQL(window)),
	},
	{
		// Org-wide: hourly MV branch UNION ALL two partial-hour live joins.
		module: "service-map",
		name: "serviceDependenciesSQL",
		label: "default",
		compile: () => runCompile(CH.serviceDependenciesSQL({}, window)),
	},
	{
		module: "service-map",
		name: "serviceDependenciesSQL",
		label: "env-scoped",
		compile: () => runCompile(CH.serviceDependenciesSQL({ deploymentEnv: "production" }, window)),
	},
	{
		module: "service-map",
		name: "serviceDependenciesForServiceQuery",
		label: "default",
		compile: () =>
			CH.compileUnsafe(CH.serviceDependenciesForServiceQuery({ serviceName: "web" }), window),
	},
	{
		module: "service-map",
		name: "serviceDependenciesCallingServiceQuery",
		label: "default",
		compile: () =>
			CH.compileUnsafe(CH.serviceDependenciesCallingServiceQuery({ serviceName: "web" }), window),
	},
	{
		module: "service-map",
		name: "serviceDependenciesInvolvingServiceQuery",
		label: "default",
		compile: () =>
			CH.compileUnsafe(CH.serviceDependenciesInvolvingServiceQuery({ serviceName: "web" }), window),
	},
	{
		// Hourly MV UNION ALL the two partial hours from raw traces. Absent from
		// this catalog until 2026-08-30, which is how its splice drifted: the
		// hourly branch floored the start to the hour while the raw branch covered
		// only the trailing one, so every non-hour-aligned window counted the whole
		// leading hour. Nothing swept it and nothing gated it.
		module: "service-map",
		name: "serviceDbEdgesSQL",
		label: "default",
		compile: () => runCompile(CH.serviceDbEdgesSQL({}, window)),
	},
	{
		module: "service-map",
		name: "serviceDbEdgesSQL",
		label: "env-scoped",
		compile: () => runCompile(CH.serviceDbEdgesSQL({ deploymentEnv: "production" }, window)),
	},
	{
		module: "service-map",
		name: "serviceDbEdgesForServiceQuery",
		label: "default",
		compile: () => CH.compileUnsafe(CH.serviceDbEdgesForServiceQuery({ serviceName: "web" }), window),
	},
	{
		module: "service-map",
		name: "serviceDbQuerySummarySQL",
		label: "default",
		compile: () => runCompile(CH.serviceDbQuerySummarySQL({ ...window, dbSystem: "postgresql" })),
	},
	{
		// Hour-aligned buckets take the sealed-rollup UNION raw-edge path; the
		// sub-hour branch below reads raw `traces` for the whole window instead,
		// and is a genuinely different SQL shape.
		module: "service-map",
		name: "serviceDbQueryTimeseriesSQL",
		label: "hourly-buckets",
		compile: () =>
			runCompile(
				CH.serviceDbQueryTimeseriesSQL({ ...window, dbSystem: "postgresql", bucketSeconds: 3600 }),
			),
	},
	{
		module: "service-map",
		name: "serviceDbQueryTimeseriesSQL",
		label: "sub-hour-buckets",
		compile: () =>
			runCompile(
				CH.serviceDbQueryTimeseriesSQL({ ...window, dbSystem: "postgresql", bucketSeconds: 300 }),
			),
	},
	{
		module: "service-map",
		name: "serviceDbTopQueriesSQL",
		label: "default",
		compile: () => runCompile(CH.serviceDbTopQueriesSQL({ ...window, dbSystem: "postgresql" })),
	},
	{
		// packages/backend/src/queries/registry.ts gcpCloudSqlStatementSpans.
		module: "service-map",
		name: "serviceDbQuerySpansQuery",
		label: "default",
		compile: () =>
			CH.compileUnsafe(
				CH.serviceDbQuerySpansQuery({
					dbSystem: "postgresql",
					dbNamespaces: ["orders"],
					queryKeys: ["11640393269246331608"],
					limit: 5,
				}),
				window,
			),
	},
	{
		// Hourly MV UNION ALL raw traces, minus the internal-resolution anti-join.
		module: "service-map",
		name: "serviceExternalEdgesSQL",
		label: "default",
		compile: () => runCompile(CH.serviceExternalEdgesSQL({ serviceName: "web" }, window)),
		// TargetType is a String column, but both branches of the UNION emit only
		// http/messaging/rpc, and the row schema holds that line.
		sampleValues: { targetType: "http" },
	},
	{
		module: "service-map",
		name: "serviceExternalEdgesSQL",
		label: "env-scoped",
		compile: () =>
			runCompile(
				CH.serviceExternalEdgesSQL({ serviceName: "web", deploymentEnv: "production" }, window),
			),
		sampleValues: { targetType: "http" },
	},

	// Trace-list enrichment fixtures.
	{
		module: "traces",
		name: "traceServicesByTraceIdsQuery",
		label: "page-enrichment",
		compile: () =>
			CH.compileUnsafe(
				CH.traceServicesByTraceIdsQuery({
					traceIds: [TRACE_ID, "4bf92f3577b34da6a3ce929d0e0e4736"],
				}),
				window,
			),
	},
	{
		module: "traces",
		name: "traceSpanStatsByTraceIdsQuery",
		label: "page-enrichment",
		compile: () =>
			CH.compileUnsafe(
				CH.traceSpanStatsByTraceIdsQuery({
					traceIds: [TRACE_ID, "4bf92f3577b34da6a3ce929d0e0e4736"],
				}),
				window,
			),
	},

	// ----- activity: the only deliberately cross-org builders in the product.
	// ----- Fixtured so the catalog's tenant-scope test actually exercises the
	// ----- cross-org branch, rather than asserting a rule nothing exemplifies.
	{
		module: "activity",
		name: "activeOrgsByErrorEventsQuery",
		label: "default",
		compile: () => CH.compileUnsafe(CH.activeOrgsByErrorEventsQuery(), { startTime: START_TIME }),
		sampleValues: { orgId: ORG_ID },
	},
	{
		module: "activity",
		name: "activeOrgsByTracesQuery",
		label: "default",
		compile: () => CH.compileUnsafe(CH.activeOrgsByTracesQuery(), { startTime: START_TIME }),
		sampleValues: { orgId: ORG_ID },
	},
	{
		module: "activity",
		name: "activeOrgsByLogsQuery",
		label: "default",
		compile: () => CH.compileUnsafe(CH.activeOrgsByLogsQuery(), { startTime: START_TIME }),
		sampleValues: { orgId: ORG_ID },
	},

	// User analytics (`/users?view=analytics`): each read once over every row and once narrowed to a
	// namespace and a service, which splits the scope predicate by the row's origin.
	{
		module: "user-analytics",
		name: "usersActiveSeriesQuery",
		label: "default",
		compile: () =>
			CH.compileUnsafe(
				CH.usersActiveSeriesQuery(USER_ANALYTICS_SCOPE, USER_ANALYTICS_DAYS),
				USER_ANALYTICS_PARAMS,
			),
	},
	{
		module: "user-analytics",
		name: "usersActiveSeriesQuery",
		label: "scoped",
		compile: () =>
			CH.compileUnsafe(
				CH.usersActiveSeriesQuery(USER_ANALYTICS_SERVICE_SCOPE, USER_ANALYTICS_DAYS),
				USER_ANALYTICS_PARAMS,
			),
	},
	{
		module: "user-analytics",
		name: "usersEngagementQuery",
		label: "default",
		compile: () =>
			CH.compileUnsafe(
				CH.usersEngagementQuery(USER_ANALYTICS_SCOPE, { endDay: FIXTURE_END_DAY }),
				USER_ANALYTICS_PARAMS,
			),
	},
	{
		module: "user-analytics",
		name: "usersLifecycleQuery",
		label: "daily",
		compile: () =>
			CH.compileUnsafe(
				CH.usersLifecycleQuery(USER_ANALYTICS_SCOPE, { interval: "day", ...USER_ANALYTICS_HISTORY }),
				USER_ANALYTICS_PARAMS,
			),
	},
	{
		module: "user-analytics",
		name: "usersLifecycleQuery",
		label: "monthly-scoped",
		compile: () =>
			CH.compileUnsafe(
				CH.usersLifecycleQuery(USER_ANALYTICS_SERVICE_SCOPE, {
					interval: "month",
					...USER_ANALYTICS_HISTORY,
				}),
				USER_ANALYTICS_PARAMS,
			),
	},
	{
		module: "user-analytics",
		name: "usersRetentionQuery",
		label: "weekly",
		compile: () =>
			CH.compileUnsafe(
				CH.usersRetentionQuery(USER_ANALYTICS_SCOPE, {
					interval: "week",
					periods: 12,
					...USER_ANALYTICS_HISTORY,
				}),
				USER_ANALYTICS_PARAMS,
			),
	},
	{
		module: "user-analytics",
		name: "usersRetentionQuery",
		label: "daily-no-events",
		compile: () =>
			CH.compileUnsafe(
				CH.usersRetentionQuery(
					{ namespaces: ["storefront"], services: [], eventServices: [] },
					{ interval: "day", periods: 14, ...USER_ANALYTICS_HISTORY },
				),
				USER_ANALYTICS_PARAMS,
			),
	},
	{
		module: "user-analytics",
		name: "usersActiveRowsQuery",
		label: "default",
		compile: () =>
			CH.compileUnsafe(
				CH.usersActiveRowsQuery(USER_ANALYTICS_SCOPE, {
					fromDay: USER_ANALYTICS_HISTORY.historyDay,
					toDay: FIXTURE_END_DAY,
				}),
				USER_ANALYTICS_PARAMS,
			),
	},
	{
		module: "user-analytics",
		name: "usersActiveRowsQuery",
		label: "scoped",
		compile: () =>
			CH.compileUnsafe(
				CH.usersActiveRowsQuery(USER_ANALYTICS_SERVICE_SCOPE, {
					fromDay: USER_ANALYTICS_HISTORY.historyDay,
					toDay: FIXTURE_END_DAY,
				}),
				USER_ANALYTICS_PARAMS,
			),
	},
	// A sixteenth of the users: the read an org too large to count whole gets.
	{
		module: "user-analytics",
		name: "usersLifecycleQuery",
		label: "weekly-sampled",
		compile: () =>
			CH.compileUnsafe(
				CH.usersLifecycleQuery(
					{ ...USER_ANALYTICS_SCOPE, buckets: 64 },
					{ interval: "week", ...USER_ANALYTICS_HISTORY },
				),
				USER_ANALYTICS_PARAMS,
			),
	},
	{
		module: "user-analytics",
		name: "usersScopesQuery",
		label: "sampled",
		compile: () =>
			CH.compileUnionUnsafe(
				CH.usersScopesQuery({
					namespaces: [],
					serviceNamespaces: USERS_SCOPE.serviceNamespaces,
					buckets: 64,
					...USER_ANALYTICS_DAYS,
				}),
				USER_ANALYTICS_PARAMS,
			),
	},
	{
		module: "user-analytics",
		name: "usersScopesQuery",
		label: "default",
		compile: () =>
			CH.compileUnionUnsafe(
				CH.usersScopesQuery({
					namespaces: [],
					serviceNamespaces: USERS_SCOPE.serviceNamespaces,
					...USER_ANALYTICS_DAYS,
				}),
				USER_ANALYTICS_PARAMS,
			),
	},
	{
		module: "user-analytics",
		name: "usersScopesQuery",
		label: "pinned",
		compile: () =>
			CH.compileUnionUnsafe(
				CH.usersScopesQuery({
					namespaces: ["storefront"],
					serviceNamespaces: USERS_SCOPE.serviceNamespaces,
					...USER_ANALYTICS_DAYS,
				}),
				USER_ANALYTICS_PARAMS,
			),
	},

	// ai-evaluations
	{
		module: "ai-evaluations",
		name: "aiEvaluationsSummaryQuery",
		label: "default",
		compile: () => CH.compileUnsafe(CH.aiEvaluationsSummaryQuery(), window),
	},
	{
		module: "ai-evaluations",
		name: "aiEvaluationTimeseriesQuery",
		label: "default",
		compile: () =>
			CH.compileUnsafe(CH.aiEvaluationTimeseriesQuery(), {
				...window,
				name: "relevance",
				bucketSeconds: 3600,
			}),
	},
	{
		module: "ai-evaluations",
		name: "aiEvaluationBreakdownQuery",
		label: "default",
		compile: () => CH.compileUnsafe(CH.aiEvaluationBreakdownQuery(), { ...window, name: "relevance" }),
	},
	{
		module: "ai-evaluations",
		name: "aiEvaluationScoresQuery",
		label: "default",
		compile: () =>
			CH.compileUnsafe(CH.aiEvaluationScoresQuery({ name: "relevance", verdict: "fail" }), window),
	},
	// ingest-rule-preview
	{
		module: "ingest-rule-preview",
		name: "ingestRuleLogMatchesQuery",
		label: "default",
		compile: () =>
			CH.compileUnsafe(
				CH.ingestRuleLogMatchesQuery({
					conditions: [{ field: "service_name", op: "eq", value: "api" }],
				}),
				window,
			),
	},
	{
		module: "ingest-rule-preview",
		name: "ingestRuleSpanMatchesQuery",
		label: "default",
		compile: () =>
			CH.compileUnsafe(
				CH.ingestRuleSpanMatchesQuery({
					conditions: [{ field: "name", op: "prefix", value: "GET " }],
				}),
				window,
			),
	},
	{
		module: "ingest-rule-preview",
		name: "ingestRuleHourlyVolumeQuery",
		label: "default",
		compile: () => CH.compileUnsafe(CH.ingestRuleHourlyVolumeQuery(), window),
	},
	{
		module: "ingest-rule-preview",
		name: "ingestRuleLogVolumeQuery",
		label: "default",
		compile: () => CH.compileUnsafe(CH.ingestRuleLogVolumeQuery(), window),
	},
	{
		module: "ingest-rule-preview",
		name: "ingestRuleSpanVolumeQuery",
		label: "default",
		compile: () => CH.compileUnsafe(CH.ingestRuleSpanVolumeQuery(), window),
	},
	{
		module: "ingest-rule-preview",
		name: "ingestRuleSpanWeightQuery",
		label: "default",
		compile: () => CH.compileUnsafe(CH.ingestRuleSpanWeightQuery(), window),
	},
	// profiles
	{
		module: "profiles",
		name: "profileStacksQuery",
		label: "default",
		compile: () =>
			CH.compileUnsafe(CH.profileStacksQuery({ service: true, unit: true }), {
				...window,
				serviceName: "api",
				sampleType: "cpu",
				sampleUnit: "nanoseconds",
			}),
	},
	{
		module: "profiles",
		name: "profileSampleTypesQuery",
		label: "default",
		compile: () =>
			CH.compileUnsafe(CH.profileSampleTypesQuery({ service: true }), {
				...window,
				serviceName: "api",
			}),
	},
	{
		module: "profiles",
		name: "profileDimensionsQuery",
		label: "default",
		compile: () =>
			CH.compileUnsafe(CH.profileDimensionsQuery({ service: true }), {
				...window,
				serviceName: "api",
			}),
	},
	{
		module: "profiles",
		name: "profileStacksQuery",
		label: "filtered",
		compile: () =>
			CH.compileUnsafe(
				CH.profileStacksQuery({
					service: true,
					unit: true,
					instance: true,
					function: true,
					attributes: [{ key: "k8s.pod.name", value: "api-7d9f" }],
				}),
				{
					...window,
					serviceName: "api",
					sampleType: "cpu",
					sampleUnit: "nanoseconds",
					serviceInstanceId: "api-1",
					functionName: "handleRequest",
				},
			),
	},
	// promql
	{
		module: "promql",
		name: "promqlSelectorQuery",
		label: "default",
		compile: () =>
			CH.compileUnsafe(
				CH.promqlSelectorQuery({
					table: "metrics_sum",
					component: "value",
					targets: [{ metricName: "http.server.requests", unit: "1" }],
					widthMs: 60_000,
					needsValues: false,
					accumulateDeltas: true,
					limit: 1001,
					conditions: () => [],
					boundConditions: () => [],
				}),
				PROMQL_SELECTOR_PARAMS,
			),
	},
	{
		module: "promql",
		name: "promqlSelectorQuery",
		label: "target_info",
		compile: () =>
			CH.compileUnsafe(
				CH.promqlSelectorQuery({
					table: "target_info",
					component: "value",
					targets: [],
					widthMs: 60_000,
					needsValues: false,
					accumulateDeltas: false,
					limit: 1001,
					conditions: () => [],
					boundConditions: () => [],
				}),
				PROMQL_SELECTOR_PARAMS,
			),
	},
	{
		// A warehouse without `metric_resources`: the same answer from raw points alone.
		module: "promql",
		name: "promqlSelectorQuery",
		label: "target_info without the rollup",
		compile: () =>
			CH.compileUnsafe(
				CH.promqlSelectorQuery({
					table: "target_info",
					component: "value",
					targets: [],
					targetInfoRollup: false,
					widthMs: 60_000,
					needsValues: false,
					accumulateDeltas: false,
					limit: 1001,
					conditions: () => [],
					boundConditions: () => [],
				}),
				PROMQL_SELECTOR_PARAMS,
			),
	},
	{
		module: "promql",
		name: "promqlCatalogQuery",
		label: "default",
		compile: () => CH.compileUnsafe(CH.promqlCatalogQuery({ limit: 50_000 }), window),
	},
	{
		module: "promql",
		name: "promqlPushdownSeriesQuery",
		label: "default",
		compile: () =>
			CH.compileUnsafe(
				CH.promqlPushdownSeriesQuery({
					table: "metrics_sum",
					component: "value",
					targets: [{ metricName: "http.server.requests", unit: "1" }],
					widthMs: 60_000,
					func: "rate",
					rangeMs: 300_000,
					steps: 60,
					stepBuckets: 1,
					rangeBuckets: 5,
					limit: 1001,
					conditions: () => [],
					boundConditions: () => [],
				}),
				PROMQL_SELECTOR_PARAMS,
			),
	},
	{
		module: "promql",
		name: "promqlPushdownGroupQuery",
		label: "default",
		compile: () =>
			CH.compileUnsafe(
				CH.promqlPushdownGroupQuery(
					{
						table: "metrics_sum",
						component: "value",
						targets: [{ metricName: "http.server.requests", unit: "1" }],
						widthMs: 60_000,
						func: "rate",
						rangeMs: 300_000,
						steps: 60,
						stepBuckets: 1,
						rangeBuckets: 5,
						limit: 1001,
						conditions: () => [],
						boundConditions: () => [],
					},
					{ op: "sum", labels: ($) => [$.ServiceName], byLe: false },
				),
				PROMQL_SELECTOR_PARAMS,
			),
	},
	{
		module: "promql",
		name: "promqlMetadataQuery",
		label: "default",
		compile: () => CH.compileUnsafe(CH.promqlMetadataQuery({ limit: 10_000 }), window),
	},
	{
		module: "promql",
		name: "promqlSeriesLabelsQuery",
		label: "default",
		compile: () =>
			CH.compileUnsafe(
				CH.promqlSeriesLabelsQuery({
					table: "metrics_sum",
					metrics: [{ metricName: "http.server.requests", unit: "1" }],
					conditions: () => [],
					limit: 10_000,
				}),
				PROMQL_RANGE_PARAMS,
			),
	},
	{
		module: "promql",
		name: "promqlExemplarsQuery",
		label: "default",
		compile: () =>
			CH.compileUnsafe(
				CH.promqlExemplarsQuery({
					table: "metrics_histogram",
					metrics: [{ metricName: "http.server.duration", unit: "s" }],
					conditions: () => [],
					slotMs: 12_000,
					limit: 101,
				}),
				PROMQL_RANGE_PARAMS,
			),
	},
	{
		module: "promql",
		name: "promqlIdentityValuesQuery",
		label: "default",
		compile: () =>
			CH.compileUnsafe(
				CH.promqlIdentityValuesQuery({ table: "metrics_sum", label: "job", limit: 10_000 }),
				PROMQL_RANGE_PARAMS,
			),
	},
	{
		module: "promql",
		name: "promqlAttributeValuesQuery",
		label: "default",
		compile: () =>
			CH.compileUnsafe(
				CH.promqlAttributeValuesQuery({ scope: "metric", keys: ["http.route"], limit: 10_000 }),
				window,
			),
	},
	{
		module: "promql",
		name: "promqlMetricResourceValuesQuery",
		label: "default",
		compile: () =>
			CH.compileUnsafe(
				CH.promqlMetricResourceValuesQuery({ key: "k8s.pod.name", limit: 10_000 }),
				PROMQL_RANGE_PARAMS,
			),
	},
	// uptime
	{
		module: "uptime",
		name: "uptimePhaseTimingsQuery",
		label: "default",
		compile: () =>
			CH.compileUnsafe(CH.uptimePhaseTimingsQuery(), {
				...window,
				monitorId: "mon_1",
				bucketSeconds: 300,
			}),
	},
	{
		module: "uptime",
		name: "uptimeChecksQuery",
		label: "default",
		compile: () =>
			CH.compileUnsafe(CH.uptimeChecksQuery({ limit: 50 }), {
				...window,
				monitorId: "mon_1",
			}),
	},
	...alertingFixtures,
	...infraFixtures,
	...remainderFixtures,
]
