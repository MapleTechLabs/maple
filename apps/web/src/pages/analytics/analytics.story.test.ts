// What the page does as people use it, ported from the Foldkit page's scene tests: which reads it
// makes, where its navigation goes, what a retry asks again for, and what each answer draws.
import { Component, type Mount } from "effect/ui"
import { MirrorTooltipBody, MountChart } from "@maple/views/kit/charts/ChartMounts"
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator, Story } from "effect/ui/testing"
import { toLoadFailure } from "@maple/views/data/load-failure"
import type { SignalPresences } from "@maple/views/data/signal-presence"
import { ReadRememberedFilterSections } from "@maple/views/kit/filters/FilterSections"
import { Array as Arr, Effect, Option, Schema, type Scope } from "effect"
import { assert, describe, expect, it } from "vitest"

import { Navigate } from "../../app-requests"
import { GetSearchConsoleStatus } from "../../queries/analytics"
import { AnalyticsPageNoDeps } from "./AnalyticsPage"
import {
	AI_CRAWLERS,
	BREAKDOWNS,
	EVENTS,
	FIXTURE_NOW,
	FIXTURE_WINDOW,
	NOT_CONNECTED as NOT_CONNECTED_WIRE,
	PRESENT,
	SEARCH_LANDING,
	SEARCH_OVERVIEW,
	SEARCH_QUERIES,
	SEARCH_TIMESERIES,
	SUMMARY,
	searchSite,
	searchStatus as searchStatusWire,
} from "./fixture-data"
import { analyticsFixtureProps } from "./fixtures"
import { AnalyticsMessage, RefetchAnalytics } from "./messages"
import { rankReferrals } from "./ai-traffic-model"
import type { Search } from "./reads"
import { searchMetricOf } from "./search-metrics"

/** A Search Console status as the page holds it, decoded from the wire fixture. */
const decodeStatus = Schema.decodeUnknownSync(GetSearchConsoleStatus.success)
const searchStatus = (overrides: Parameters<typeof searchStatusWire>[0] = {}) =>
	decodeStatus(searchStatusWire(overrides))
const NOT_CONNECTED = decodeStatus(NOT_CONNECTED_WIRE)

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

/** Every read of the page that a test answers or leaves out. */
const READS = [
	"breakdowns",
	"events",
	"live",
	"summary",
	"mix",
	"timeseries",
	"pageviews",
	"pages",
	"previousSummary",
	"previousPageviews",
	"aiReferrals",
	"previousAiReferrals",
	"aiCrawlers",
	"traceSamples",
	"searchStatus",
	"searchOverview",
	"searchTimeseries",
	"searchQueries",
	"searchLanding",
] as const

type QueryArgs = Readonly<Record<string, unknown>>
const decodeArgs = Schema.decodeUnknownOption(Schema.Record(Schema.String, Schema.Unknown))

/** The page entered on `search`, drawn: its window, presence and theme read, every other read out. */
const page = (
	search: Search,
	presence: SignalPresences = PRESENT,
	props: ReturnType<typeof analyticsFixtureProps> & { openRail?: "filters" } = analyticsFixtureProps(
		"org_story",
		search,
	),
) =>
	Effect.gen(function* () {
		const s = yield* HtmlScene.make(AnalyticsPageNoDeps, props)
		s.expectExact(ReadRememberedFilterSections).resolve(ReadRememberedFilterSections, {})
		s.loaded("window", { ...FIXTURE_WINDOW, nowMs: FIXTURE_NOW })
		s.loaded("presence", presence)
		s.loaded("themeColors", {})
		s.loaded("chartRuntime", {})
		return keep(s)
	})

/** The same, not drawn: for which reads and requests the page makes. */
const story = (search: Search, presence: SignalPresences = PRESENT) =>
	Effect.gen(function* () {
		const s = yield* Story.make(AnalyticsPageNoDeps, analyticsFixtureProps("org_story", search))
		s.expectExact(ReadRememberedFilterSections).resolve(ReadRememberedFilterSections, {})
		s.loaded("window", { ...FIXTURE_WINDOW, nowMs: FIXTURE_NOW })
		s.loaded("presence", presence)
		s.loaded("themeColors", {})
		s.loaded("chartRuntime", {})
		return keep(s)
	})

type Scene = Effect.Success<ReturnType<typeof page>> | Effect.Success<ReturnType<typeof story>>

/** What each read was last kept out or answered at, per scene: a read at new args is out again. */
const settledAt = new WeakMap<object, Map<string, string>>()
const argsKey = (
	s: { readonly queryInfo: ReadonlyArray<{ readonly name: string; readonly args: unknown }> },
	name: string,
) =>
	JSON.stringify(
		Option.getOrUndefined(Arr.findFirst(s.queryInfo, (query) => query.name === name))?.args ?? null,
	)

type Steps = {
	readonly queryInfo: ReadonlyArray<{ readonly name: string; readonly args: unknown }>
	readonly keepPending: (name: (typeof READS)[number]) => void
}

/** Leaves every read that is on, and not yet answered at its args, out. */
const keep = <S extends Steps>(s: S): S => {
	const seen = settledAt.get(s) ?? new Map<string, string>()
	settledAt.set(s, seen)
	Arr.forEach(READS, (name) => {
		const key = argsKey(s, name)
		if (key === "null" || seen.get(name) === key) return
		seen.set(name, key)
		s.keepPending(name)
	})
	return s
}

/** Marks a read answered at its args, then keeps out any read the answer turned on. */
const answered = <S extends Steps>(s: S, name: (typeof READS)[number]): S => {
	settledAt.get(s)?.set(name, argsKey(s, name))
	return keep(s)
}

/** A query's args now; `undefined` while it is off. */
const argsOf = (s: Scene, name: string): QueryArgs | undefined =>
	Option.getOrUndefined(
		Option.flatMap(
			Arr.findFirst(s.queryInfo, (query) => query.name === name),
			(query) => decodeArgs(query.args),
		),
	)

const isOn = (s: Scene, name: string): boolean => argsOf(s, name) !== undefined

/** The slots a Refetch asked for; the Refetch is resolved. */
const decodeSlots = Schema.decodeUnknownOption(Schema.Struct({ slots: Schema.Array(Schema.String) }))
const refetched = (s: Scene): ReadonlyArray<string> | undefined => {
	const args = Option.getOrUndefined(
		Arr.findFirst(s.pending, (run) => run.command.name === RefetchAnalytics.key),
	)?.command.args
	s.resolve(RefetchAnalytics, Component.noop)
	return Option.getOrUndefined(Option.map(decodeSlots(args), ({ slots }) => slots))
}

const text = (value: string) => Locator.text(value, { exact: true })
const failure = toLoadFailure("The warehouse is down")

/** Answers the search reads once the status names an imported property. */
const populated = (s: Effect.Success<ReturnType<typeof page>>) => {
	answered(s.loaded("searchStatus", searchStatus()), "searchStatus")
	keep(s)
	answered(s.loaded("searchOverview", SEARCH_OVERVIEW), "searchOverview")
	answered(s.loaded("searchTimeseries", SEARCH_TIMESERIES), "searchTimeseries")
	answered(s.loaded("searchQueries", SEARCH_QUERIES), "searchQueries")
	answered(s.loaded("searchLanding", SEARCH_LANDING), "searchLanding")
	return trendMounted(s, "Clicks per day")
}

/** The trend chart's mounts, acknowledged running for the metric it draws. */
const trendMounted = <S extends { readonly expectMount: (mount: Mount.Any) => S }>(s: S, label: string): S =>
	s
		.expectMount(
			MountChart({ chartId: "search-trend", ariaLabel: label, renderer: "canvas", reportPlot: false }),
		)
		.expectMount(MirrorTooltipBody())

describe("web analytics reads", () => {
	it("an org that never sent sessions reads no overview series", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* page({}, { sessions: { status: "absent", lastSeenMs: null } })
					assert.isFalse(isOn(s, "summary"))
					s.expect(text("No visits yet")).toExist()
					s.expect(text("Set up web analytics")).toExist()
				}),
			),
		).resolves.toBeUndefined())
})

describe("web analytics retries and refreshes", () => {
	it("the Search tab charts the metric the URL names", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* story({ tab: "search", searchMetric: "position" })
					s.send(AnalyticsMessage.PickedSearchMetric({ metric: "ctr" })).expectExact(
						Navigate.make({ url: "/analytics?tab=search&searchMetric=ctr", isReplace: true }),
					)
					s.resolve(Navigate, Component.noop)
					expect(searchMetricOf("position").label).toBe("Avg position")
					expect(searchMetricOf("nonsense").label).toBe("Clicks")
				}),
			),
		).resolves.toBeUndefined())

	it("every Search read failing the same way is one failure, and its retry asks for them all", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* page({ tab: "search" })
					answered(s.loaded("searchStatus", searchStatus()), "searchStatus")
					keep(s)
					answered(s.loadFailed("searchOverview", failure), "searchOverview")
					answered(s.loadFailed("searchTimeseries", failure), "searchTimeseries")
					answered(s.loadFailed("searchQueries", failure), "searchQueries")
					answered(s.loadFailed("searchLanding", failure), "searchLanding")
					s.expect(text("Couldn't load search data")).toExist()
					s.expect(text("Couldn't load queries")).toBeAbsent()
					s.click(HtmlLocator.role("button", { name: "Try again" }))
					expect(refetched(s)).toEqual([
						"searchOverview",
						"searchTimeseries",
						"searchQueries",
						"searchLanding",
					])
				}),
			),
		).resolves.toBeUndefined())
})

describe("web analytics while page views are out", () => {
	const pageViewsTile = HtmlLocator.role("button", { name: /^Page views/ })

	it("draws no page view count or change until they answer", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* page({})
					answered(s.loaded("summary", SUMMARY), "summary")
					answered(s.loaded("timeseries", []), "timeseries")
					answered(s.loaded("previousSummary", SUMMARY), "previousSummary")
					answered(
						s.loaded("previousPageviews", [
							{ bucket: "2026-09-20 00:00:00", pageViews: 1_200, sessions: 300 },
						]),
						"previousPageviews",
					)
					s.expect(HtmlLocator.role("button", { name: /^Sessions/ })).toExist()
					s.expect(pageViewsTile).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined())

	it("says they failed, and their chart offers a retry of that read alone", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* page({ metric: "pageViews" })
					answered(s.loaded("summary", SUMMARY), "summary")
					answered(s.loaded("timeseries", []), "timeseries")
					answered(s.loadFailed("pageviews", failure), "pageviews")
					s.expect(Locator.inside(pageViewsTile, text("Couldn't load"))).toExist()
					s.expect(text("Couldn't load the trend")).toExist()
					s.click(HtmlLocator.role("button", { name: "Try again" }))
					expect(refetched(s)).toEqual(["pageviews"])
				}),
			),
		).resolves.toBeUndefined())

	it("charts the metric the URL names, and a picked tile replaces it there", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* page({ metric: "pageViews", country: "DE" })
					answered(s.loaded("summary", SUMMARY), "summary")
					answered(s.loaded("timeseries", []), "timeseries")
					answered(s.loadFailed("pageviews", failure), "pageviews")
					s.expect(text("Couldn't load the trend")).toExist()
					s.click(HtmlLocator.role("button", { name: /^Sessions/ }))
					s.expectExact(
						Navigate.make({ url: "/analytics?country=DE&metric=sessions", isReplace: true }),
					)
					s.resolve(Navigate, Component.noop)
				}),
			),
		).resolves.toBeUndefined())
})

describe("web analytics drawn", () => {
	it("Funnels and paths opens on the visitors the page is filtered to", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* page({ country: "DE", traffic: "all" })
					answered(s.loaded("summary", SUMMARY), "summary")
					answered(s.loaded("breakdowns", BREAKDOWNS), "breakdowns")
					s.expect(HtmlLocator.role("link", { name: "Funnels and paths" })).toHaveAttribute(
						"href",
						"/product-analytics?country=DE",
					)
				}),
			),
		).resolves.toBeUndefined())

	it("Replays opens on the window the page shows, its default too", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* page({})
					answered(s.loaded("summary", SUMMARY), "summary")
					answered(s.loaded("breakdowns", BREAKDOWNS), "breakdowns")
					s.expect(HtmlLocator.role("link", { name: "View session replays" })).toHaveAttribute(
						"href",
						"/replays?timePreset=1w",
					)
				}),
			),
		).resolves.toBeUndefined())

	it("Replays opens on the visitors the page is filtered to", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* page({ country: "DE", browserName: "Chrome", pagePath: "/pricing" })
					answered(s.loaded("summary", SUMMARY), "summary")
					answered(s.loaded("breakdowns", BREAKDOWNS), "breakdowns")
					s.expect(HtmlLocator.role("link", { name: "View session replays" })).toHaveAttribute(
						"href",
						"/replays?browser=Chrome&country=DE&page=%2Fpricing&timePreset=1w",
					)
				}),
			),
		).resolves.toBeUndefined())

	it("a page row on a list of several sites filters to its own site", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* page({ country: "DE" })
					answered(s.loaded("breakdowns", BREAKDOWNS), "breakdowns")
					answered(
						s.loaded("pages", [
							{ host: "acme.test", pagePath: "/pricing", pageViews: 300, sessions: 90 },
							{ host: "docs.acme.test", pagePath: "/pricing", pageViews: 40, sessions: 20 },
						]),
						"pages",
					)
					s.click(HtmlLocator.role("button", { name: /^\/pricing\s*40/ }))
					s.expectExact(
						Navigate.make({
							url: "/analytics?host=docs.acme.test&pagePath=%2Fpricing&country=DE",
							isReplace: false,
						}),
					)
					s.resolve(Navigate, Component.noop)
				}),
			),
		).resolves.toBeUndefined())

	const DOCS_PRICING = { host: "docs.acme.test", pagePath: "/pricing" }
	const docsRow = { host: "docs.acme.test", pagePath: "/pricing", pageViews: 40, sessions: 20 }

	/** Follows the navigation the last step asked for, and enters the page on it. */
	const followed = (s: Scene, url: string, search: Search) => {
		s.expectExact(Navigate.make({ url, isReplace: false }))
		s.resolve(Navigate, Component.noop)
		s.props(analyticsFixtureProps("org_story", search))
		keep(s)
		return keep(
			s.subscription(`analytics-route:${JSON.stringify(url)}`, AnalyticsMessage.ReadRoute({ search })),
		)
	}

	it("the same page row again takes its site out, once the list holds that site alone", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* page({})
					answered(s.loaded("breakdowns", BREAKDOWNS), "breakdowns")
					answered(
						s.loaded("pages", [
							{ host: "acme.test", pagePath: "/pricing", pageViews: 300, sessions: 90 },
							docsRow,
						]),
						"pages",
					)
					s.click(HtmlLocator.role("button", { name: /^\/pricing\s*40/ }))
					followed(s, "/analytics?host=docs.acme.test&pagePath=%2Fpricing", DOCS_PRICING)
					answered(s.loaded("pages", [docsRow]), "pages")
					s.click(HtmlLocator.role("button", { name: /^\/pricing\s*40/ }))
					s.expectExact(Navigate.make({ url: "/analytics", isReplace: false }))
					s.resolve(Navigate, Component.noop)
				}),
			),
		).resolves.toBeUndefined())

	it.each([
		{
			picked: "in the rail",
			pick: AnalyticsMessage.ChangedFilter({ key: "host", value: "docs.acme.test" }),
		},
		{
			picked: "from the sites",
			pick: AnalyticsMessage.ToggledFilter({ key: "host", value: "docs.acme.test" }),
		},
	])("a site the viewer then picks $picked outlives a page row", ({ pick }) =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* story({})
					s.send(
						AnalyticsMessage.ToggledFilter({
							key: "pagePath",
							value: "/pricing",
							host: "docs.acme.test",
						}),
					)
					followed(s, "/analytics?host=docs.acme.test&pagePath=%2Fpricing", DOCS_PRICING)
					s.send(AnalyticsMessage.ClickedClearFilters())
					followed(s, "/analytics", {})
					s.send(pick)
					followed(s, "/analytics?host=docs.acme.test", { host: "docs.acme.test" })
					const row = AnalyticsMessage.ToggledFilter({ key: "pagePath", value: "/pricing" })
					s.send(row)
					followed(s, "/analytics?host=docs.acme.test&pagePath=%2Fpricing", DOCS_PRICING)
					s.send(row)
					followed(s, "/analytics?host=docs.acme.test", { host: "docs.acme.test" })
				}),
			),
		).resolves.toBeUndefined(),
	)

	it("a row of a site already picked does not claim that site", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* story({ host: "docs.acme.test" })
					// Rows still on screen from before the site was picked name it.
					s.send(
						AnalyticsMessage.ToggledFilter({
							key: "pagePath",
							value: "/pricing",
							host: "docs.acme.test",
						}),
					)
					followed(s, "/analytics?host=docs.acme.test&pagePath=%2Fpricing", DOCS_PRICING)
					s.send(AnalyticsMessage.ToggledFilter({ key: "pagePath", value: "/pricing" }))
					followed(s, "/analytics?host=docs.acme.test", { host: "docs.acme.test" })
				}),
			),
		).resolves.toBeUndefined())

	it("a page picked in the rail keeps the site, and so do filters the history brings back", () =>
		expect(
			run(
				Effect.gen(function* () {
					const docsUrl = "/analytics?host=docs.acme.test"
					const pricingUrl = `${docsUrl}&pagePath=%2Fpricing`
					const row = (value: string) => AnalyticsMessage.ToggledFilter({ key: "pagePath", value })
					const s = yield* story({})
					s.send(
						AnalyticsMessage.ToggledFilter({
							key: "pagePath",
							value: "/pricing",
							host: "docs.acme.test",
						}),
					)
					followed(s, pricingUrl, DOCS_PRICING)
					s.send(row("/checkout"))
					followed(s, `${docsUrl}&pagePath=%2Fcheckout`, {
						host: "docs.acme.test",
						pagePath: "/checkout",
					})
					s.send(row("/checkout"))
					followed(s, docsUrl, { host: "docs.acme.test" })

					// Back to an entry whose site the viewer had picked: the later row click owns none of it.
					s.props(analyticsFixtureProps("org_story", DOCS_PRICING))
					keep(s)
					s.subscription(
						`analytics-route:${JSON.stringify(pricingUrl)}`,
						AnalyticsMessage.ReadRoute({ search: DOCS_PRICING }),
					)
					s.send(row("/pricing"))
					followed(s, docsUrl, { host: "docs.acme.test" })
				}),
			),
		).resolves.toBeUndefined())

	it("Google's search visits point to the Search tab, where Search Console connects", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* page({})
					answered(s.loaded("summary", SUMMARY), "summary")
					answered(s.loaded("breakdowns", BREAKDOWNS), "breakdowns")
					answered(s.loaded("searchStatus", NOT_CONNECTED), "searchStatus")
					s.expect(text("63 sessions from Google Search")).toExist()
					s.expect(HtmlLocator.role("link", { name: "Connect Search Console" })).toHaveAttribute(
						"href",
						"/analytics?tab=search",
					)
				}),
			),
		).resolves.toBeUndefined()

		// a card sorts by sessions when its page views had not arrived as it mounted
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* page({})
					answered(s.loaded("breakdowns", BREAKDOWNS), "breakdowns")
					answered(
						s.loaded("pages", [
							{
								host: "shop.acme.test",
								pagePath: "/most-viewed",
								pageViews: 300,
								sessions: 10,
							},
							{
								host: "shop.acme.test",
								pagePath: "/most-sessions",
								pageViews: 100,
								sessions: 50,
							},
						]),
						"pages",
					)
					// Sorted by sessions, as the card mounted before its page views arrived: no Views head is the sort.
					s.expect(text("/most-viewed")).toExist()
					s.expect(
						Locator.and(
							HtmlLocator.role("button", { name: "Views" }),
							Locator.attr("data-active"),
						),
					).toBeAbsent()
					s.expect(
						Locator.and(
							HtmlLocator.role("button", { name: "Views" }),
							Locator.not(Locator.attr("data-active")),
						),
					).toExist()
				}),
			),
		).resolves.toBeUndefined()

		// an org without Search Console gets the connect on-ramp, not demo data
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* page({ tab: "search" })
					answered(s.loaded("searchStatus", NOT_CONNECTED), "searchStatus")
					assert.isFalse(isOn(s, "searchOverview"))
					s.expect(text("See what people search before they land here")).toExist()
					s.expect(HtmlLocator.role("link", { name: "Connect Search Console" })).toExist()
					s.expect(text("What people searched")).toExist()
				}),
			),
		).resolves.toBeUndefined()

		// a revoked grant asks to reconnect; a failed first import shows Google's error
		await expect(
			run(
				Effect.gen(function* () {
					const revoked = yield* page({ tab: "search" })
					answered(revoked.loaded("searchStatus", searchStatus({ revoked: true })), "searchStatus")
					revoked.expect(text("Reconnect Google Search Console")).toExist()
					const failed = yield* page({ tab: "search" })
					answered(
						failed.loaded(
							"searchStatus",
							searchStatus({
								sites: [
									searchSite({
										watermarkDate: null,
										lastError: "User does not have sufficient permission",
									}),
								],
							}),
						),
						"searchStatus",
					)
					failed.expect(text("Couldn't import from Search Console")).toExist()
					failed.expect(text("User does not have sufficient permission")).toExist()
				}),
			),
		).resolves.toBeUndefined()

		// the Search tab's rail holds only the event filter
		await expect(
			run(
				Effect.gen(function* () {
					const s = populated(yield* page({ tab: "search" }))
					answered(s.loaded("breakdowns", BREAKDOWNS), "breakdowns")
					answered(s.loaded("events", EVENTS), "events")
					s.expect(text("checkout_started")).toExist()
					s.expect(text("www.google.com")).toBeAbsent()
					s.expect(text("Humans")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a sort that fails inside the expanded table says so there, and leaving the tab closes it", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = populated(yield* page({ tab: "search" }))
					s.click(HtmlLocator.role("button", { name: /Expand table.*quer/ }))
					s.click(
						Locator.inside(
							HtmlLocator.role("dialog"),
							HtmlLocator.role("button", { name: "Impressions" }),
						),
					)
					keep(s)
					answered(s.loadFailed("searchQueries", failure), "searchQueries")
					s.expect(
						Locator.inside(HtmlLocator.role("dialog"), text("Couldn't load queries")),
					).toExist()
					s.props(analyticsFixtureProps("org_story", {}))
					keep(s)
					s.subscription('analytics-route:"/analytics"', AnalyticsMessage.ReadRoute({ search: {} }))
					s.expect(HtmlLocator.role("dialog")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()

		// the AI tab draws its crawlers
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* page({ tab: "ai" })
					answered(s.loaded("aiCrawlers", AI_CRAWLERS), "aiCrawlers")
					s.expect(text("GPTBot")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})
})

describe("web analytics lists that are not the whole story", () => {
	it("page views and events that failed to load are not called missing, and each is asked for again", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* page({})
					answered(s.loaded("breakdowns", BREAKDOWNS), "breakdowns")
					s.expect(text("No page views in this window")).toBeAbsent()
					answered(s.loadFailed("pages", failure), "pages")
					answered(s.loaded("events", EVENTS), "events")
					s.expect(text("Couldn't load pages")).toExist()
					s.expect(text("No page views in this window")).toBeAbsent()
					s.click(HtmlLocator.role("button", { name: "Try again" }))
					expect(refetched(s)).toEqual(["pages"])
					answered(s.loaded("pages", []), "pages")
					s.expect(text("Couldn't load pages")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined())

	it("AI referrals that failed leave no ranking loading beside their error", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* page({ tab: "ai" })
					answered(s.loaded("aiCrawlers", AI_CRAWLERS), "aiCrawlers")
					s.expect(Locator.className("h-64")).toExist()
					answered(s.loadFailed("aiReferrals", failure), "aiReferrals")
					s.expect(text("Couldn't load AI referrals")).toExist()
					s.expect(Locator.className("h-64")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined())

	it("an assistant's card claims no crawler fetches only once they are read", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* page({ tab: "ai" })
					answered(s.loaded("aiReferrals", []), "aiReferrals")
					s.expect(text("No crawler fetches")).toBeAbsent()
					answered(s.loaded("aiCrawlers", AI_CRAWLERS), "aiCrawlers")
					s.expect(text("No crawler fetches")).toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("a list cut at its limit says it is the top of a longer one", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* page({})
					const referrerHosts = Arr.makeBy(50, (index) => ({
						name: `site-${index}.test`,
						count: 2,
					}))
					answered(s.loaded("breakdowns", { ...BREAKDOWNS, referrerHosts }), "breakdowns")
					s.expect(text("Top 50 referrers")).toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("an assistant is new only against a previous period that was read", () => {
		const current = new Map([["chatgpt", { visits: 3, spark: [], topLanding: null }]])
		const change = (previous: ReadonlyMap<string, number> | undefined) =>
			Arr.map(rankReferrals(current, previous), (rank) => rank.shareDeltaPoints)
		expect(change(undefined)).toEqual([undefined])
		expect(change(new Map([["claude", 4]]))).toEqual([null])
	})
})
