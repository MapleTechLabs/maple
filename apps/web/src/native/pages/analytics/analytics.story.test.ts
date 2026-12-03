// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// What the page does as people use it, ported from the Foldkit page's scene tests: which reads it
// makes, where its navigation goes, what a retry asks again for, and what each answer draws.
import { Component, type Mount } from "@effect/ui"
import { MirrorTooltipBody, MountChart } from "@maple/views/kit/charts/ChartMounts"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator, Story } from "@effect/ui/testing"
import { toLoadFailure } from "@maple/views/data/load-failure"
import type { SignalPresences } from "@maple/views/data/signal-presence"
import { ReadRememberedFilterSections } from "@maple/views/kit/filters/FilterSections"
import { Array as Arr, Effect, Option, Schema, type Scope } from "effect"
import { assert, describe, expect, it } from "vitest"
import { CloseRailSheet, Navigate } from "../../app-requests"
import { DESKTOP_MEDIA } from "../../context"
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
import { AnalyticsMessage, CompleteReloadSpin, RefetchAnalytics, RefreshAnalytics } from "./messages"
import type { Search } from "./reads"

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

/** The URL the page asked for; the Navigate is resolved. */
const navigated = (s: Scene): string => {
	const args = Option.getOrUndefined(Arr.findFirst(s.pending, (run) => run.command.name === Navigate.key))
		?.command.args
	const url = typeof args === "object" && args !== null && "url" in args ? String(args.url) : ""
	s.resolve(Navigate, Component.noop)
	return url
}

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
	it("the resolved window asks for the page's reads, the overview's and the live count", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* story({})
					assert.isTrue(isOn(s, "breakdowns"))
					assert.isTrue(isOn(s, "live"))
					assert.isTrue(isOn(s, "summary"))
					assert.isFalse(isOn(s, "aiCrawlers"))
				}),
			),
		).resolves.toBeUndefined())

	it("the AI tab asks for referrals and crawlers instead of the overview series", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* story({ tab: "ai" })
					assert.isTrue(isOn(s, "aiCrawlers"))
					assert.isFalse(isOn(s, "timeseries"))
				}),
			),
		).resolves.toBeUndefined())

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

	it("the Search tab asks for the status first, then the reads once a property has imported", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* story({ tab: "search" })
					assert.isTrue(isOn(s, "searchStatus"))
					assert.isFalse(isOn(s, "searchOverview"))
					answered(s.loaded("searchStatus", searchStatus()), "searchStatus")
					assert.isTrue(isOn(s, "searchOverview"))
					assert.isTrue(isOn(s, "searchQueries"))
					assert.isTrue(isOn(s, "searchLanding"))
				}),
			),
		).resolves.toBeUndefined())

	it("the reads end at the last complete day, so today's partial data never counts", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* story({ tab: "search" })
					answered(
						s.loaded(
							"searchStatus",
							searchStatus({ sites: [searchSite({ watermarkDate: "2026-10-01" })] }),
						),
						"searchStatus",
					)
					expect(argsOf(s, "searchOverview")).toMatchObject({ completeThrough: "2026-09-30" })
				}),
			),
		).resolves.toBeUndefined())

	it("sorting a table by impressions asks the read for the top rows by impressions", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* story({ tab: "search" })
					answered(s.loaded("searchStatus", searchStatus()), "searchStatus")
					s.send(AnalyticsMessage.ClickedSearchSort({ table: "queries", key: "impressions" }))
					expect(argsOf(s, "searchQueries")).toMatchObject({
						sortBy: "impressions",
						sortDir: "desc",
					})
					keep(s)
					// Names and position start ascending: lower position is better.
					s.send(AnalyticsMessage.ClickedSearchSort({ table: "pages", key: "position" }))
					expect(argsOf(s, "searchLanding")).toMatchObject({ sortBy: "position", sortDir: "asc" })
					keep(s)
				}),
			),
		).resolves.toBeUndefined())

	it("with an event picked, the pages read counts it as a conversion", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* story({ tab: "search", eventName: "signup" })
					answered(s.loaded("searchStatus", searchStatus()), "searchStatus")
					expect(argsOf(s, "searchLanding")).toMatchObject({ conversionEvent: "signup" })
				}),
			),
		).resolves.toBeUndefined())
})

describe("web analytics navigation", () => {
	it("a breakdown row toggles its filter through the URL", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* story({})
					s.send(AnalyticsMessage.ToggledFilter({ key: "country", value: "US" }))
					expect(navigated(s)).toBe("/analytics?country=US")
					s.props(analyticsFixtureProps("org_story", { country: "US" }))
					keep(s)
					s.send(AnalyticsMessage.ToggledFilter({ key: "country", value: "US" }))
					expect(navigated(s)).toBe("/analytics")
				}),
			),
		).resolves.toBeUndefined())

	it("clearing filters keeps the window and the tab", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* story({ tab: "ai", country: "US", timePreset: "24h" })
					s.send(AnalyticsMessage.ClickedClearFilters())
					expect(navigated(s)).toBe("/analytics?timePreset=24h&tab=ai")
				}),
			),
		).resolves.toBeUndefined())

	it("an empty Search window offers the last month; picking another property moves the URL", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* story({ tab: "search", timePreset: "24h" })
					s.send(AnalyticsMessage.ClickedWidenSearchRange())
					expect(navigated(s)).toBe("/analytics?timePreset=1mo&tab=search")
					s.send(AnalyticsMessage.PickedSearchSite({ siteUrl: "https://blog.acme.dev/" }))
					expect(navigated(s)).toBe(
						"/analytics?timePreset=24h&tab=search&site=https%3A%2F%2Fblog.acme.dev%2F",
					)
				}),
			),
		).resolves.toBeUndefined())
})

describe("web analytics retries and refreshes", () => {
	it("the header reload refetches every read but the rail's", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* story({})
					s.send(AnalyticsMessage.ClickedReload())
					assert.isTrue(Arr.some(s.pending, (run) => run.command.name === RefreshAnalytics.key))
					s.resolve(RefreshAnalytics, Component.noop)
					s.resolve(CompleteReloadSpin, AnalyticsMessage.CompletedReloadSpin({ version: 1 }))
					s.loaded("window", { ...FIXTURE_WINDOW, nowMs: FIXTURE_NOW })
					keep(s)
				}),
			),
		).resolves.toBeUndefined())

	it("a failed AI read shows its failure, and Try again asks for the failed reads alone", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* page({ tab: "ai" })
					answered(s.loadFailed("aiCrawlers", failure), "aiCrawlers")
					s.expect(text("Couldn't load AI crawlers")).toExist()
					s.click(HtmlLocator.role("button", { name: "Try again" }))
					expect(refetched(s)).toEqual(["aiCrawlers"])
					// Referrals failed but the previous window answered: Try again asks for the failed one only.
					const t = yield* story({ tab: "ai" })
					answered(t.loadFailed("aiReferrals", failure), "aiReferrals")
					answered(t.loaded("previousAiReferrals", []), "previousAiReferrals")
					t.send(AnalyticsMessage.ClickedRetryAiReferrals())
					expect(refetched(t)).toEqual(["aiReferrals"])
				}),
			),
		).resolves.toBeUndefined())

	it("a failed status shows its failure, and Retry asks for it again", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* page({ tab: "search" })
					answered(s.loadFailed("searchStatus", failure), "searchStatus")
					assert.isFalse(isOn(s, "searchOverview"))
					s.expect(text("Couldn't load Search Console")).toExist()
					s.click(HtmlLocator.role("button", { name: "Try again" }))
					expect(refetched(s)).toEqual(["searchStatus"])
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

	it("a failed trend read shows its error, not an empty window", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* page({ tab: "search" })
					answered(s.loaded("searchStatus", searchStatus()), "searchStatus")
					keep(s)
					answered(s.loadFailed("searchTimeseries", failure), "searchTimeseries")
					s.expect(text("Couldn't load the search trend")).toExist()
					s.expect(text("No search data in this window")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined())

	it("while the first import runs, the status poll re-reads it and the tab moves on", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* story({ tab: "search" })
					answered(
						s.loaded(
							"searchStatus",
							searchStatus({ sites: [searchSite({ watermarkDate: null })] }),
						),
						"searchStatus",
					)
					assert.isFalse(isOn(s, "searchQueries"))
					s.send(AnalyticsMessage.TickedSearchImportPoll())
					expect(refetched(s)).toEqual(["searchStatus"])
					answered(s.loaded("searchStatus", searchStatus()), "searchStatus")
					assert.isTrue(isOn(s, "searchOverview"))
				}),
			),
		).resolves.toBeUndefined())

	it("the live badge's poll refetches the live count", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* story({})
					s.send(AnalyticsMessage.TickedLivePoll())
					expect(refetched(s)).toEqual(["live"])
				}),
			),
		).resolves.toBeUndefined())
})

describe("web analytics drawn", () => {
	it("loaded breakdowns render their cards and the active filter chips", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* page({ country: "US" })
					answered(s.loaded("breakdowns", BREAKDOWNS), "breakdowns")
					s.expect(text("www.google.com")).toExist()
					s.expect(text("Clear all")).toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("the events card links to Product analytics", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* page({ timePreset: "7d" })
					answered(s.loaded("breakdowns", BREAKDOWNS), "breakdowns")
					answered(s.loaded("events", [{ name: "add_to_cart", events: 12, sessions: 4 }]), "events")
					s.expect(text("add_to_cart")).toExist()
					s.expect(HtmlLocator.role("link", { name: "Funnels and paths" })).toHaveAttribute(
						"href",
						"/product-analytics?timePreset=7d",
					)
				}),
			),
		).resolves.toBeUndefined())

	it("Google's search visits point to the Search tab, where Search Console connects", () =>
		expect(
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
		).resolves.toBeUndefined())

	it("a card sorts by sessions when its page views had not arrived as it mounted", () =>
		expect(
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
		).resolves.toBeUndefined())

	it("an org without Search Console gets the connect on-ramp, not demo data", () =>
		expect(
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
		).resolves.toBeUndefined())

	it("with no property to read, the event rail has nothing to filter and stays away", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* page({ tab: "search" })
					answered(s.loaded("breakdowns", BREAKDOWNS), "breakdowns")
					answered(
						s.loaded("events", [{ name: "signup_marker", events: 9, sessions: 7 }]),
						"events",
					)
					s.expect(text("signup_marker")).toBeAbsent()
					answered(s.loaded("searchStatus", NOT_CONNECTED), "searchStatus")
					s.expect(text("signup_marker")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined())

	it("a revoked grant asks to reconnect; a failed first import shows Google's error", () =>
		expect(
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
		).resolves.toBeUndefined())

	it("populated: KPIs, the lag note, queries, and pages with their sessions", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = populated(yield* page({ tab: "search" }))
					s.expect(
						text(
							"Data through Sep 29. Google's latest days are preliminary and can still change.",
						),
					).toExist()
					s.expect(text("Avg position")).toExist()
					s.expect(text("opentelemetry tracing")).toExist()
					s.expect(text("41%")).toExist()
					s.expect(text("96")).toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("picking a tile charts that metric", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = populated(yield* page({ tab: "search" }))
					s.expect(text("Clicks per day")).toExist()
					s.click(
						Locator.and(
							HtmlLocator.role("button", { name: /Avg position/ }),
							Locator.attr("aria-pressed"),
						),
					)
					trendMounted(s, "Avg position per day")
					s.expect(text("Avg position per day")).toExist()
					s.expect(text("Clicks per day")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined())

	it("the filter narrows a table to the rows that match", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = populated(yield* page({ tab: "search" }))
					s.type(HtmlLocator.label("Filter queries"), "Pricing")
					s.expect(text("acme pricing")).toExist()
					s.expect(text("opentelemetry tracing")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined())

	it("the Search tab's rail holds only the event filter", () =>
		expect(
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
		).resolves.toBeUndefined())

	it("a sort that fails inside the expanded table says so there, and leaving the tab closes it", () =>
		expect(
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
		).resolves.toBeUndefined())

	it("the AI tab draws its crawlers", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* page({ tab: "ai" })
					answered(s.loaded("aiCrawlers", AI_CRAWLERS), "aiCrawlers")
					s.expect(text("GPTBot")).toExist()
				}),
			),
		).resolves.toBeUndefined())
})

const PHONE = { ...DESKTOP_MEDIA, isMobile: true, isBelowSm: true, isBelowLg: true }
const inlineRail = Locator.attr("data-slot", "page-filter-sidebar")
const filterSheet = HtmlLocator.role("dialog", { name: "Filters" })

describe("analytics: the filter rail below lg", () => {
	it("draws the rail in the sheet the shell holds open, not inline", () =>
		expect(
			run(
				Effect.gen(function* () {
					const props = {
						...analyticsFixtureProps("org_story", {}, PHONE),
						openRail: "filters" as const,
					}
					const s = yield* page({}, PRESENT, props)
					s.expect(filterSheet).toExist()
					s.expect(inlineRail).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined())

	it("draws no rail while the sheet is closed, and the inline rail at lg and up", () =>
		expect(
			run(
				Effect.gen(function* () {
					const phone = yield* page({}, PRESENT, analyticsFixtureProps("org_story", {}, PHONE))
					phone.expect(filterSheet).toBeAbsent()
					phone.expect(inlineRail).toBeAbsent()
					const desktop = yield* page({})
					desktop.expect(inlineRail).toExist()
					desktop.expect(filterSheet).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined())

	it("asks the shell to close the sheet", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* story({})
					s.send(AnalyticsMessage.ClosedRailSheet()).expectExact(CloseRailSheet)
					s.resolve(CloseRailSheet, Component.noop)
				}),
			),
		).resolves.toBeUndefined())
})
