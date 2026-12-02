// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// What the page does as people use it, ported from the Foldkit page's scene tests: which reads it
// makes, where its navigation goes, how the step drafts follow the URL, and what each answer draws.
import { Component } from "@effect/ui"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator, Story } from "@effect/ui/testing"
import * as Chart from "@maple/views/charts/chart"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { MeasureChartContainer } from "@maple/views/kit/charts/ChartMounts"
import { initFilterSections } from "@maple/views/kit/filters/FilterSections"
import * as AsyncData from "@maple/views/data/async-data"
import { draftFromFunnelStep } from "../dashboards/widget/funnel-filters"
import { ReadRememberedFilterSections } from "@maple/views/kit/filters/FilterSections"
import { Array as Arr, Effect, Option, Order, Schema, type Scope } from "effect"
import { fromString } from "@/route/url"
import { assert, describe, expect, it } from "vitest"
import { urlToAppRoute } from "../../../route"
import { Navigate } from "../../app-requests"
import { StepEdit } from "../../kit/FunnelSteps"
import type { Search } from "./definition"
import { FIXTURE_WINDOW } from "./fixture-data"
import { productAnalyticsFixtureProps } from "./fixtures"
import { pageViewHtml } from "./page-view-html"
import { ProductAnalyticsMessage, RetryProductAnalytics, WaitForTypingPause } from "./messages"
import { ProductAnalyticsPageNoDeps } from "./ProductAnalyticsPage"
import type { EventRow, FunnelRow } from "./rows"

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const EVENTS: ReadonlyArray<EventRow> = [
	{ eventName: "$pageview", kind: "navigation", count: 38_412, sessions: 9_204, persons: 4_812 },
	{ eventName: "signup_started", kind: "custom", count: 1_488, sessions: 1_260, persons: 1_206 },
	{ eventName: "signup_completed", kind: "custom", count: 742, sessions: 742, persons: 742 },
]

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

const isOn = (s: Scene, name: string): boolean => argsOf(s, name) !== undefined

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

const filterTyped = (s: Scene, index: number, value: string) =>
	s
		.send(
			ProductAnalyticsMessage.ChangedStep({
				scope: "funnel",
				edit: StepEdit.ChangedText({ index, field: "filterClause", value }),
				isTyping: true,
			}),
		)
		.keepPending(WaitForTypingPause)

/** A pause started for an older draft ends: it writes nothing. */
const STALE_PAUSE = ProductAnalyticsMessage.PausedTyping({ version: -1 })

const text = (value: string) => Locator.text(value, { exact: true })

/** A drawn chart measures its box. */
const measured = MeasureChartContainer()

describe("product analytics reads", () => {
	it("the Events tab reads the rail's options and this window's and the previous window's events", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* story({})
					assert.isTrue(isOn(s, "breakdowns"))
					assert.isTrue(isOn(s, "events"))
					assert.isTrue(isOn(s, "previousEvents"))
					assert.isFalse(isOn(s, "funnel"))
				}),
			),
		).resolves.toBeUndefined())

	it("a funnel runs only once a step names something, with the drop-off details by default", () =>
		expect(
			run(
				Effect.gen(function* () {
					assert.isFalse(isOn(yield* story({ tab: "funnels" }), "funnel"))
					const s = yield* story({ tab: "funnels", steps: SIGNUP, country: "DE" })
					expect(argsOf(s, "funnel")).toMatchObject({
						steps: SIGNUP,
						keyBy: "person",
						windowSeconds: 86_400,
						details: true,
						country: "DE",
					})
				}),
			),
		).resolves.toBeUndefined())

	it("names typed with stray spaces still match their events", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* story({
						tab: "funnels",
						steps: [{ kind: "event", eventName: "signup " }],
					})
					expect(argsOf(s, "funnel")).toMatchObject({
						steps: [{ kind: "event", eventName: "signup" }],
					})
				}),
			),
		).resolves.toBeUndefined())

	it("paths wait for an anchor", () =>
		expect(
			run(
				Effect.gen(function* () {
					assert.isFalse(isOn(yield* story({ tab: "paths" }), "paths"))
					const s = yield* story({
						tab: "paths",
						anchor: { kind: "event", eventName: "signup_completed" },
					})
					expect(argsOf(s, "paths")).toMatchObject({ direction: "after", depth: 3, branches: 4 })
				}),
			),
		).resolves.toBeUndefined())

	it("the funnel is read again for the window before, counts only", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* story({ tab: "funnels", steps: SIGNUP })
					expect(argsOf(s, "funnel")).toMatchObject({
						startTime: FIXTURE_WINDOW.startTime,
						details: true,
					})
					expect(argsOf(s, "previousFunnel")).toMatchObject({
						startTime: "2026-10-20 00:00:00",
						endTime: FIXTURE_WINDOW.startTime,
						details: false,
					})
				}),
			),
		).resolves.toBeUndefined())

	it("a breakdown splits the funnel into up to twenty groups", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* story({ tab: "funnels", steps: SIGNUP, breakdown: "utmSource" })
					expect(argsOf(s, "funnelBreakdown")).toMatchObject({
						breakdownBy: "utmSource",
						breakdownLimit: 20,
						details: false,
					})
				}),
			),
		).resolves.toBeUndefined())

	it("a page step is offered every page viewed in the window", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* story({ tab: "funnels", steps: SIGNUP })
					expect(argsOf(s, "pages")).toMatchObject({
						startTime: FIXTURE_WINDOW.startTime,
						limit: 100,
					})
				}),
			),
		).resolves.toBeUndefined())

	it("a one-step funnel asks for no breakdown", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* story({
						tab: "funnels",
						steps: SIGNUP.slice(0, 1),
						breakdown: "country",
					})
					assert.isFalse(isOn(s, "funnelBreakdown"))
				}),
			),
		).resolves.toBeUndefined())

	it("a user property breakdown asks for every kind of property key and for the split", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* story({ tab: "funnels", steps: SIGNUP, breakdown: "user:plan" })
					const scopeOf = (name: string) => {
						const scope = argsOf(s, name)?.scope
						return typeof scope === "string" ? scope : "event"
					}
					expect(
						Arr.sort(
							Arr.map(["attributeKeys", "userPropertyKeys", "groupPropertyKeys"], scopeOf),
							Order.String,
						),
					).toEqual(["event", "group", "user"])
					expect(argsOf(s, "funnelBreakdown")).toMatchObject({ breakdownBy: "user:plan" })
				}),
			),
		).resolves.toBeUndefined())

	it("Try again refetches the failed panel's reads", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* story({ tab: "funnels", steps: SIGNUP })
					s.send(ProductAnalyticsMessage.ClickedRetry({ slot: "funnel" })).expectExact(
						RetryProductAnalytics,
					)
					assert.deepStrictEqual(s.pending[0]?.command.args, { slot: "funnel" })
					s.resolve(RetryProductAnalytics, Component.noop)
				}),
			),
		).resolves.toBeUndefined())
})

describe("product analytics navigation", () => {
	it("an Events row's Funnel opens the Funnels tab with that event as step 1", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* story({})
					s.send(
						ProductAnalyticsMessage.ClickedStartFunnel({
							step: { kind: "event", eventName: "signup_started" },
						}),
					)
					expect(navigated(s)).toMatchObject({
						tab: "funnels",
						steps: [{ kind: "event", eventName: "signup_started" }],
					})
				}),
			),
		).resolves.toBeUndefined())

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

	it("picking a breakdown writes it to the URL, and None clears it", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* story({ tab: "funnels", steps: SIGNUP })
					s.send(ProductAnalyticsMessage.PickedBreakdown({ value: "attribute:plan" }))
					assert.strictEqual(navigated(s).breakdown, "attribute:plan")
					s.send(ProductAnalyticsMessage.PickedBreakdown({ value: "not-a-dimension" }))
					assert.isFalse(hasNavigation(s))
					s.send(ProductAnalyticsMessage.PickedBreakdown({ value: "group:tier" }))
					assert.strictEqual(navigated(s).breakdown, "group:tier")
					const split = yield* story({ tab: "funnels", steps: SIGNUP, breakdown: "country" })
					split.send(ProductAnalyticsMessage.PickedBreakdown({ value: "" }))
					const cleared = navigated(split)
					expect(cleared).toMatchObject({ tab: "funnels", steps: SIGNUP })
					assert.isUndefined(cleared.breakdown)
				}),
			),
		).resolves.toBeUndefined())
})

describe("product analytics step drafts", () => {
	it("a typed step name reaches the URL after a pause, and only the last pause counts", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* story({ tab: "funnels", steps: [{ kind: "event", eventName: "" }] })
					typing(s, "sign")
					const first = s.model.typingVersion
					typing(s, "signup")
					const second = s.model.typingVersion
					pauseEnds(s, first)
					assert.isFalse(hasNavigation(s))
					pauseEnds(s, second)
					expect(navigated(s).steps).toEqual([{ kind: "event", eventName: "signup" }])
				}),
			),
		).resolves.toBeUndefined())

	it("a filter change mid-typing carries the typed step, and its pause no longer writes", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* story({ tab: "funnels", steps: [{ kind: "event", eventName: "" }] })
					typing(s, "signup")
					const typed = s.model.typingVersion
					s.send(ProductAnalyticsMessage.ChangedFilter({ key: "country", value: "DE" }))
					expect(navigated(s).steps).toEqual([{ kind: "event", eventName: "signup" }])
					pauseEnds(s, typed)
					assert.isFalse(hasNavigation(s))
				}),
			),
		).resolves.toBeUndefined())

	it("a row's Funnel replaces a half-typed funnel, even when the URL already starts there", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* story({
						tab: "funnels",
						steps: [{ kind: "event", eventName: "signup_started" }],
					})
					s.send(
						ProductAnalyticsMessage.ChangedStep({
							scope: "funnel",
							edit: StepEdit.Added(),
							isTyping: false,
						}),
					)
					navigated(s)
					s.send(
						ProductAnalyticsMessage.ClickedStartFunnel({
							step: { kind: "event", eventName: "signup_started" },
						}),
					)
					expect(s.model.steps).toEqual([{ kind: "event", eventName: "signup_started" }])
					navigated(s)
				}),
			),
		).resolves.toBeUndefined())

	it("the page's own URL write keeps the draft; Back to another definition replaces it", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* story({ tab: "funnels" })
					s.send(
						ProductAnalyticsMessage.ChangedStep({
							scope: "funnel",
							edit: StepEdit.Added(),
							isTyping: false,
						}),
					)
					const written = navigated(s)
					// Typing continued before the route arrived: the draft is ahead of the URL and stays.
					typing(s, "sig")
					const typed = s.model.typingVersion
					routed(s, { tab: "funnels", ...written })
					expect(s.model.steps).toEqual([{ kind: "event", eventName: "sig" }])
					routed(s, { tab: "funnels", steps: SIGNUP })
					expect(s.model.steps).toEqual(SIGNUP)
					// The replaced draft's pause writes nothing.
					pauseEnds(s, typed)
					assert.isFalse(hasNavigation(s))
				}),
			),
		).resolves.toBeUndefined())

	it("Back to another window mid-typing restarts the pause; the page's own write keeps it", () =>
		expect(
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
		).resolves.toBeUndefined())

	it("a Page anchor with no path yet stays a Page anchor", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* story({ tab: "paths" })
					s.send(
						ProductAnalyticsMessage.ChangedStep({
							scope: "paths",
							edit: StepEdit.SetKind({ index: 0, kind: "page" }),
							isTyping: false,
						}),
					)
					expect(s.model.anchor).toEqual({ kind: "page", pagePath: "" })
					routed(s, { tab: "paths", ...navigated(s) })
					assert.strictEqual(s.model.anchor.kind, "page")
				}),
			),
		).resolves.toBeUndefined())

	it("a step's property filter reaches the URL once it parses, and Enter does not wait", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* story({ tab: "funnels", steps: SIGNUP })
					s.send(ProductAnalyticsMessage.ToggledStepFilters())
					assert.isFalse(hasNavigation(s))
					filterTyped(s, 1, 'method = "google"')
					assert.isFalse(hasNavigation(s))
					const typed = s.model.typingVersion
					s.send(ProductAnalyticsMessage.SubmittedStepFilter())
					const entered = navigated(s)
					expect(entered.steps).toEqual([
						{ kind: "event", eventName: "signup_started" },
						{
							kind: "event",
							eventName: "signup_completed",
							attributeEquals: { method: "google" },
						},
					])
					pauseEnds(s, typed)
					// Half a clause does not parse: the step keeps running with the filter that did.
					routed(s, { tab: "funnels", ...entered })
					filterTyped(s, 1, 'method = "google" AND plan')
					const half = s.model.typingVersion
					s.send(ProductAnalyticsMessage.SubmittedStepFilter())
					expect(navigated(s).steps?.[1]).toEqual({
						kind: "event",
						eventName: "signup_completed",
						attributeEquals: { method: "google" },
					})
					pauseEnds(s, half)
				}),
			),
		).resolves.toBeUndefined())

	it("a clause that does not parse says why under its step", () =>
		expect(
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
		).resolves.toBeUndefined())

	it("a step keeps its own filter when another step is removed while its clause is half typed", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* story({
						tab: "funnels",
						steps: [
							{ kind: "event", eventName: "page_viewed", attributeEquals: { page: "pricing" } },
							{
								kind: "event",
								eventName: "page_viewed",
								attributeEquals: { page: "checkout" },
							},
						],
					})
					filterTyped(s, 1, "page = ")
					s.send(
						ProductAnalyticsMessage.ChangedStep({
							scope: "funnel",
							edit: StepEdit.Removed({ index: 0 }),
							isTyping: false,
						}),
					)
					expect(navigated(s).steps).toEqual([
						{ kind: "event", eventName: "page_viewed", attributeEquals: { page: "checkout" } },
					])
					s.resolve(WaitForTypingPause, STALE_PAUSE)
				}),
			),
		).resolves.toBeUndefined())

	it("emptying a filter to retype it keeps the filter lines", () =>
		expect(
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
					s.type(HtmlLocator.label("Step 2 attribute filter"), "")
					s.expect(HtmlLocator.label("Step 2 attribute filter")).toExist()
					s.resolve(WaitForTypingPause, STALE_PAUSE)
				}),
			),
		).resolves.toBeUndefined())

	it("an Events row's Funnel starts clean, even on the event being edited", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* story({
						tab: "funnels",
						steps: [{ kind: "event", eventName: "signup_started" }],
					})
					s.send(ProductAnalyticsMessage.ToggledStepFilters())
					filterTyped(s, 0, "plan =")
					s.send(
						ProductAnalyticsMessage.ClickedStartFunnel({
							step: { kind: "event", eventName: "signup_started" },
						}),
					)
					expect(s.model.steps).toEqual([{ kind: "event", eventName: "signup_started" }])
					navigated(s)
					s.resolve(WaitForTypingPause, STALE_PAUSE)
				}),
			),
		).resolves.toBeUndefined())

	it("a shared funnel with a filtered step opens with its filter line, and the toggle clears it", () =>
		expect(
			run(
				Effect.gen(function* () {
					const filtered: Search = {
						tab: "funnels",
						steps: [
							{ kind: "event", eventName: "signup_started" },
							{
								kind: "event",
								eventName: "signup_completed",
								attributeEquals: { method: "google" },
							},
						],
					}
					const drawn = yield* page(filtered)
					drawn
						.expect(HtmlLocator.label("Step 2 attribute filter"))
						.toHaveValue('method = "google"')
					const s = yield* story(filtered)
					s.send(ProductAnalyticsMessage.ToggledStepFilters())
					expect(navigated(s).steps).toEqual(SIGNUP)
				}),
			),
		).resolves.toBeUndefined())
})

describe("product analytics answers", () => {
	it("the Events tab lists every name with a way into a funnel", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* page({})
					s.loaded("events", EVENTS)
					s.expect(text("signup_completed")).toExist()
					s.expect(text("Page view")).toExist()
					s.expect(text("Top custom event")).toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("exactly 200 names is a full answer; one more says the totals are capped", () =>
		expect(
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
				}),
			),
		).resolves.toBeUndefined())

	it("an org without events is told where they come from", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* page({})
					s.loaded("events", [])
					s.expect(text("No product events in this window")).toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("a funnel's answer draws its conversion, how long it takes and where the leavers went", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* page({ tab: "funnels", steps: SIGNUP })
					s.loaded("funnel", FUNNEL).expectMount(measured)
					s.expect(text("Biggest drop")).toExist()
					s.expect(text("median · 90% within 10m")).toExist()
					// 464 dropped before signup_completed: 116 opened the docs, 232 did nothing else.
					s.expect(text("docs_opened")).toExist()
					s.expect(text("25%")).toExist()
					s.expect(text("nothing after")).toExist()
					s.expect(text("50%")).toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("the funnel is compared with the window before", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* page({ tab: "funnels", steps: SIGNUP })
					s.loaded("funnel", FUNNEL).expectMount(measured)
					// 61.5% now against 50% the week before.
					s.loaded("previousFunnel", [
						{ name: "signup_started", value: 1_000 },
						{ name: "signup_completed", value: 500 },
					])
					s.expect(Locator.attr("title", "Up 11.5 pts vs the previous period")).toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("a breakdown compares each group with everyone", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* page({ tab: "funnels", steps: SIGNUP, breakdown: "utmSource" })
					s.loaded("funnel", FUNNEL).expectMount(measured)
					s.loaded("funnelBreakdown", [
						{ name: "signup_started", value: 400, group: "newsletter" },
						{ name: "signup_completed", value: 300, group: "newsletter" },
						{ name: "signup_started", value: 806, group: "google" },
						{ name: "signup_completed", value: 442, group: "google" },
					])
					s.expect(text("By UTM source")).toExist()
					// The newsletter converts 75% against 61.5% overall; google 54.8%.
					s.expect(text("75%")).toExist()
					s.expect(Locator.attr("title", "Up 13.5 pts vs everyone in this window")).toExist()
					s.expect(Locator.attr("title", "Down 6.7 pts vs everyone in this window")).toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("a group nobody entered is left out, and a breakdown with no groups says so", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* page({ tab: "funnels", steps: SIGNUP, breakdown: "utmSource" })
					s.loaded("funnel", FUNNEL).expectMount(measured)
					s.loaded("funnelBreakdown", [
						{ name: "signup_started", value: 0, group: "partner" },
						{ name: "signup_completed", value: 4, group: "partner" },
					])
					s.expect(text("partner")).toBeAbsent()
					s.expect(text("Nobody who entered has a UTM source in this window.")).toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("breakdown groups read as the filter rail names them", () =>
		expect(
			run(
				Effect.gen(function* () {
					const byCountry = yield* page({ tab: "funnels", steps: SIGNUP, breakdown: "country" })
					byCountry.loaded("funnel", FUNNEL).expectMount(measured)
					byCountry.loaded("funnelBreakdown", [
						{ name: "signup_started", value: 700, group: "DE" },
						{ name: "signup_completed", value: 400, group: "DE" },
						{ name: "signup_started", value: 506, group: "(none)" },
						{ name: "signup_completed", value: 342, group: "(none)" },
					])
					byCountry.expect(text("🇩🇪 Germany")).toExist()
					byCountry.expect(text("Not set")).toExist()
					const byReferrer = yield* page({
						tab: "funnels",
						steps: SIGNUP,
						breakdown: "referrerHost",
					})
					byReferrer.loaded("funnel", FUNNEL).expectMount(measured)
					byReferrer.loaded("funnelBreakdown", [
						{ name: "signup_started", value: 1_206, group: "(none)" },
						{ name: "signup_completed", value: 742, group: "(none)" },
					])
					byReferrer.expect(text("Direct")).toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("counting by User with nobody identified says why the funnel is empty", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* page({ tab: "funnels", steps: SIGNUP, keyBy: "user" })
					s.loaded("funnel", [
						{ name: "signup_started", value: 0 },
						{ name: "signup_completed", value: 0 },
					])
					s.expect(
						text(
							"Count by User only counts identified users. Try Person, or check the first step's name.",
						),
					).toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("a one-step funnel says a second step is needed to compare groups", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* page({ tab: "funnels", steps: SIGNUP.slice(0, 1), breakdown: "country" })
					s.loaded("funnel", [{ name: "signup_started", value: 1_206 }]).expectMount(measured)
					s.expect(text("Add a second step to compare how each group converts.")).toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("a funnel nobody finished says so instead of showing a time", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* page({ tab: "funnels", steps: SIGNUP })
					s.loaded("funnel", [
						{ name: "signup_started", value: 1_206 },
						{
							name: "signup_completed",
							value: 0,
							p50Ms: 0,
							p90Ms: 0,
							sinceStartP50Ms: 0,
							sinceStartP90Ms: 0,
						},
					]).expectMount(measured)
					s.expect(text("nobody converted")).toExist()
					s.expect(text("under 1s")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined())

	it("a user property breakdown titles its panel by the key", () =>
		expect(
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
		).resolves.toBeUndefined())

	it("walking back from the anchor, a sequence that runs out is where it started", () =>
		expect(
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
		).resolves.toBeUndefined())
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

	it("while the previous period refetches for a new definition, its old rows are not compared", async () => {
		expect(await drawn(AsyncData.Success({ data: BEFORE }))).toContain(COMPARED)
		expect(await drawn(AsyncData.Refreshing({ data: BEFORE }))).not.toContain(COMPARED)
	})
})
