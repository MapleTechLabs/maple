// What the page does as people use it, ported from the Foldkit page's scene tests: which reads it
// makes, where its navigation goes, how the step drafts follow the URL, and what each answer draws.
import { Component } from "effect/ui"
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator, Story } from "effect/ui/testing"
import * as Chart from "@maple/views/charts/chart"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { MeasureChartContainer } from "@maple/views/kit/charts/ChartMounts"
import { initFilterSections } from "@maple/views/kit/filters/FilterSections"
import * as AsyncData from "@maple/views/data/async-data"
import { draftFromFunnelStep } from "../dashboards/widget/funnel-filters"
import { ReadRememberedFilterSections } from "@maple/views/kit/filters/FilterSections"
import { Array as Arr, Effect, HashSet, Option, Schema, type Scope } from "effect"
import { fromString } from "@/route/url"
import { assert, describe, expect, it } from "vitest"
import { urlToAppRoute } from "../../route"
import { Navigate } from "../../app-requests"
import { StepEdit } from "../../kit/FunnelSteps"
import type { Search } from "./definition"
import { FIXTURE_WINDOW } from "./fixture-data"
import { productAnalyticsFixtureProps } from "./fixtures"
import { pageViewHtml } from "./page-view-html"
import { populationOf } from "./definition"
import { anchorOf, isCompleteEventList } from "./PathsTab"
import { ProductAnalyticsMessage, WaitForTypingPause } from "./messages"
import { ProductAnalyticsPageNoDeps } from "./ProductAnalyticsPage"
import type { EventRow, FunnelRow } from "./rows"

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const FUNNEL: ReadonlyArray<FunnelRow> = [
	{ name: "signup_started", value: 1_206 },
	{
		name: "signup_completed",
		value: 742,
		p50Ms: 41_000,
		p90Ms: 600_000,
		sinceStartP50Ms: 41_000,
		sinceStartP90Ms: 600_000,
		leavers: [
			{ name: "docs_opened", count: 116 },
			{ name: "", count: 232 },
		],
	},
]

const SIGNUP: NonNullable<Search["steps"]> = [
	{ kind: "event", eventName: "signup_started" },
	{ kind: "event", eventName: "signup_completed" },
]

/** Every read of the page: the steps drive what people do, the reads are answered where they matter. */
const READS = [
	"breakdowns",
	"events",
	"previousEvents",
	"funnel",
	"previousFunnel",
	"funnelBreakdown",
	"attributeKeys",
	"userPropertyKeys",
	"groupPropertyKeys",
	"pages",
	"paths",
] as const

/** Leaves every read that is on unanswered. */
const keepReads = <
	S extends {
		readonly keepPending: (name: (typeof READS)[number]) => S
		readonly queryInfo: ReadonlyArray<{ readonly name: string; readonly args: unknown }>
	},
>(
	s: S,
) =>
	Arr.reduce(
		Arr.filter(READS, (name) =>
			Arr.some(s.queryInfo, (query) => query.name === name && query.args !== undefined),
		),
		s,
		(steps, name) => steps.keepPending(name),
	)

/** The page entered on `search` (messages and Commands), its rail's sections read and its window resolved. */
const story = (search: Search) =>
	Effect.gen(function* () {
		const s = yield* Story.make(
			ProductAnalyticsPageNoDeps,
			productAnalyticsFixtureProps("org_story", search),
		)
		s.expectExact(ReadRememberedFilterSections).resolve(ReadRememberedFilterSections, {})
		s.loaded("window", FIXTURE_WINDOW)
		return keepReads(s)
	})

/** The same, drawn: for what the answers show. */
const page = (search: Search) =>
	Effect.gen(function* () {
		const s = yield* HtmlScene.make(
			ProductAnalyticsPageNoDeps,
			productAnalyticsFixtureProps("org_story", search),
		)
		s.expectExact(ReadRememberedFilterSections).resolve(ReadRememberedFilterSections, {})
		s.loaded("window", FIXTURE_WINDOW)
		return keepReads(s)
	})

type Scene = Effect.Success<ReturnType<typeof story>>

/** A query's args as the read takes them: its fields by name. */
type QueryArgs = Readonly<Record<string, unknown>>
const decodeArgs = Schema.decodeUnknownOption(Schema.Record(Schema.String, Schema.Unknown))

/** A query's args now; `undefined` while it is off. */
const argsOf = (s: Scene, name: string): QueryArgs | undefined =>
	Option.getOrUndefined(
		Option.flatMap(
			Arr.findFirst(s.queryInfo, (query) => query.name === name),
			(query) => decodeArgs(query.args),
		),
	)

/** The URL the page asked for, decoded by the app's router; the Navigate is resolved. */
const navigated = (s: Scene): Partial<Search> => {
	const args = Option.getOrUndefined(Arr.findFirst(s.pending, (run) => run.command.name === Navigate.key))
		?.command.args
	const url = typeof args === "object" && args !== null && "url" in args ? String(args.url) : ""
	s.resolve(Navigate, Component.noop)
	const route = urlToAppRoute(Option.getOrThrow(fromString(`https://app.maple.test${url}`)))
	return route._tag === "ProductAnalytics" ? route.search : {}
}

const hasNavigation = (s: Scene): boolean => Arr.some(s.pending, (run) => run.command.name === Navigate.key)

/** The URL catches up: the props carry the search the page (or Back) navigated to. */
const routed = (s: Scene, search: Search) => {
	const argsNow = (name: string) => JSON.stringify(argsOf(s, name) ?? null)
	const windowBefore = argsNow("window")
	const before = Arr.map(READS, (name) => [name, argsNow(name)] as const)
	s.props(productAnalyticsFixtureProps("org_story", search))
	// The window resolves to the fixture week again; the reads the new URL asks for stay out.
	if (windowBefore !== argsNow("window")) s.loaded("window", FIXTURE_WINDOW)
	Arr.forEach(before, ([name, args]) => {
		if (args !== argsNow(name) && argsOf(s, name) !== undefined) s.keepPending(name)
	})
	s.send(ProductAnalyticsMessage.ReadRoute({ search }))
}

/** A keystroke in a step's name: its typing pause starts, and is left running. */
const typing = (s: Scene, value: string, index = 0) =>
	s
		.send(
			ProductAnalyticsMessage.ChangedStep({
				scope: "funnel",
				edit: StepEdit.ChangedText({ index, field: "eventName", value }),
				isTyping: true,
			}),
		)
		.keepPending(WaitForTypingPause)

/** The oldest typing pause ends, answering the version it was started for. */
const pauseEnds = (s: Scene, version: number) =>
	s.resolve(WaitForTypingPause, ProductAnalyticsMessage.PausedTyping({ version }))

/** A pause started for an older draft ends: it writes nothing. */
const STALE_PAUSE = ProductAnalyticsMessage.PausedTyping({ version: -1 })

const text = (value: string) => Locator.text(value, { exact: true })

/** A drawn chart measures its box. */
const measured = MeasureChartContainer()

describe("product analytics navigation", () => {
	it("the rail's traffic and event keys do not apply here", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* story({})
					s.send(ProductAnalyticsMessage.ToggledFilter({ key: "traffic", value: "bots" }))
					assert.isFalse(hasNavigation(s))
					s.send(ProductAnalyticsMessage.ToggledFilter({ key: "country", value: "DE" }))
					assert.strictEqual(navigated(s).country, "DE")
				}),
			),
		).resolves.toBeUndefined())
})

it("product analytics step drafts", async () => {
	// Back to another window mid-typing restarts the pause; the page's own write keeps it
	await expect(
		run(
			Effect.gen(function* () {
				const blank: Search = { tab: "funnels", steps: [{ kind: "event", eventName: "" }] }
				const s = yield* story(blank)
				typing(s, "sig")
				const typed = s.model.typingVersion
				routed(s, { ...blank, timePreset: "24h" })
				expect(s.model.steps).toEqual([{ kind: "event", eventName: "sig" }])
				const restarted = s.model.typingVersion
				pauseEnds(s, typed)
				assert.isFalse(hasNavigation(s))
				pauseEnds(s, restarted)
				expect(navigated(s)).toMatchObject({
					timePreset: "24h",
					steps: [{ kind: "event", eventName: "sig" }],
				})

				// The page's own write landing late does not cancel a later keystroke's pause.
				const own = yield* story(blank)
				typing(own, "sig")
				pauseEnds(own, own.model.typingVersion)
				const committed = navigated(own)
				typing(own, "signup")
				const later = own.model.typingVersion
				routed(own, { tab: "funnels", ...committed })
				pauseEnds(own, later)
				assert.isTrue(hasNavigation(own))
				navigated(own)
			}),
		),
	).resolves.toBeUndefined()

	// a clause that does not parse says why under its step
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* page({
					tab: "funnels",
					steps: [
						{ kind: "event", eventName: "signup_started" },
						{
							kind: "event",
							eventName: "signup_completed",
							attributeEquals: { method: "google" },
						},
					],
				})
				s.type(HtmlLocator.label("Step 2 attribute filter"), 'method = "google" AND plan')
				s.expect(text('"plan" is not a key = "value" clause')).toExist()
				s.resolve(WaitForTypingPause, STALE_PAUSE)
			}),
		),
	).resolves.toBeUndefined()
})

it("product analytics answers", async () => {
	// exactly 200 names is a full answer; one more says the totals are capped
	await expect(
		run(
			Effect.gen(function* () {
				const names = (count: number): ReadonlyArray<EventRow> =>
					Arr.makeBy(count, (index) => ({
						eventName: `event_${index}`,
						kind: "custom",
						count: 1,
						sessions: 1,
						persons: 1,
					}))
				const full = yield* page({})
				full.loaded("events", names(200))
				full.expect(text("200+")).toBeAbsent()
				const capped = yield* page({})
				capped.loaded("events", names(201))
				capped.expect(text("across the top 200 names")).toExist()
				const note = Locator.text("Filters the top 200 names only.", { exact: false })
				capped.expect(note).toBeAbsent()
				capped.type(HtmlLocator.label("Filter events"), "checkout")
				capped.expect(note).toExist()
			}),
		),
	).resolves.toBeUndefined()

	// an org without events is told where they come from
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* page({})
				s.loaded("events", [])
				s.expect(text("No product events in this window")).toExist()
			}),
		),
	).resolves.toBeUndefined()

	// filters that match nothing are named, not a missing setup
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* page({ country: "DE" })
				s.loaded("events", [])
				s.expect(text("No product events match these filters")).toExist()
				s.expect(text("No product events in this window")).toBeAbsent()
			}),
		),
	).resolves.toBeUndefined()

	// a user property breakdown titles its panel by the key
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* page({ tab: "funnels", steps: SIGNUP, breakdown: "user:plan" })
				s.loaded("funnel", FUNNEL).expectMount(measured)
				s.loaded("funnelBreakdown", [
					{ name: "signup_started", value: 400, group: "pro" },
					{ name: "signup_completed", value: 300, group: "pro" },
				])
				s.expect(text("By plan")).toExist()
				s.expect(
					text(
						"each person counts under the property's current value; without one they are Not set",
					),
				).toExist()
			}),
		),
	).resolves.toBeUndefined()

	// walking back from the anchor, a sequence that runs out is where it started
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* page({
					tab: "paths",
					direction: "before",
					anchor: { kind: "event", eventName: "plan_started" },
				})
				s.loaded("paths", [
					{ hop: 1, fromNode: "plan_started", toNode: "/pricing", count: 40 },
					{ hop: 2, fromNode: "/pricing", toNode: "", count: 40 },
				]).expectMount(measured)
				s.expect(text("Where sequences started")).toExist()
				s.expect(text("Where sequences ended")).toBeAbsent()
			}),
		),
	).resolves.toBeUndefined()
})

describe("product analytics previous period", () => {
	/** The Funnels tab drawn with this window's answer and the previous window's in `previous`. */
	const drawn = (previous: AsyncData.AsyncData<ReadonlyArray<FunnelRow>, LoadFailure>) =>
		pageViewHtml(
			{
				search: { tab: "funnels", steps: SIGNUP },
				steps: Arr.map(SIGNUP, draftFromFunnelStep),
				anchor: { kind: "event", eventName: "" },
				showsStepFilters: false,
				draftsVersion: 0,
				eventsQuery: "",
				eventsKind: "all",
				failedFavicons: [],
				filterSections: initFilterSections(),
				chart: Chart.init(),
				isReloading: false,
				data: {
					breakdowns: AsyncData.Loading(),
					events: AsyncData.Loading(),
					previousEvents: AsyncData.Loading(),
					funnel: AsyncData.Success({ data: FUNNEL }),
					previousFunnel: previous,
					funnelBreakdown: AsyncData.Loading(),
					attributeKeys: AsyncData.Loading(),
					userPropertyKeys: AsyncData.Loading(),
					groupPropertyKeys: AsyncData.Loading(),
					pages: AsyncData.Loading(),
					paths: AsyncData.Loading(),
				},
			},
			FIXTURE_WINDOW,
		)
	const BEFORE: ReadonlyArray<FunnelRow> = [
		{ name: "signup_started", value: 1_000 },
		{ name: "signup_completed", value: 500 },
	]
	const COMPARED = 'title="Up 11.5 pts vs the previous period"'

	it("Replays opens on the window the page shows, its default too", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* page({})
					s.expect(HtmlLocator.role("link", { name: "View session replays" })).toHaveAttribute(
						"href",
						"/replays?timePreset=1w",
					)
				}),
			),
		).resolves.toBeUndefined())

	it("while the previous period refetches for a new definition, its old rows are not compared", async () => {
		expect(await drawn(AsyncData.Success({ data: BEFORE }))).toContain(COMPARED)
		expect(await drawn(AsyncData.Refreshing({ data: BEFORE }))).not.toContain(COMPARED)
	})
})

it("starts new paths from a page or an event, by what the window's event list holds", () => {
	const events = HashSet.make("$screen", "add_to_cart", "/odd-event")
	expect(anchorOf("add_to_cart", events, true)).toEqual({ kind: "event", eventName: "add_to_cart" })
	expect(anchorOf("/odd-event", events, true)).toEqual({ kind: "event", eventName: "/odd-event" })
	expect(anchorOf("/pricing", events, true)).toEqual({ kind: "page", pagePath: "/pricing" })
	// A mobile screen has no leading slash.
	expect(anchorOf("Checkout", events, true)).toEqual({ kind: "page", pagePath: "Checkout" })
	// An incomplete list proves nothing about a name it lacks.
	expect(anchorOf("Checkout", events, false)).toEqual({ kind: "event", eventName: "Checkout" })
	expect(anchorOf("/pricing", events, false)).toEqual({ kind: "page", pagePath: "/pricing" })
})

it("trusts an event list only when it loaded, was not cut and is not filtered", () => {
	const row: EventRow = { eventName: "add_to_cart", kind: "custom", count: 1, sessions: 1, persons: 1 }
	const listOf = (rows: number) => Arr.makeBy(rows, () => row)
	const loaded = (rows: number) => AsyncData.Success({ data: listOf(rows) })
	expect(isCompleteEventList(loaded(200), {})).toBe(true)
	expect(isCompleteEventList(AsyncData.Success({ data: [] }), {})).toBe(false)
	expect(isCompleteEventList(loaded(201), {})).toBe(false)
	expect(isCompleteEventList(loaded(3), { country: "DE" })).toBe(false)
	// `?country=` filters nothing.
	expect(isCompleteEventList(loaded(3), { country: "" })).toBe(true)
	expect(populationOf({ country: "", browserName: "Safari" })).toEqual({ browserName: "Safari" })
	// Rows kept from the search before this one.
	expect(isCompleteEventList(AsyncData.Refreshing({ data: listOf(3) }), {})).toBe(false)
})
