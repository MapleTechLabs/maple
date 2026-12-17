// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The engineers' Overview's logic, as the Foldkit page's scene tests drove it: which reads start
// and with what, what Try again and Reload ask again, the URL it writes, and the setup card.
import { Component } from "effect/ui"
import { HtmlScene, HtmlLocator } from "effect/ui/html/testing"
import { THEME_TOKENS } from "./Metrics"
import { Locator, Story } from "effect/ui/testing"
import * as Chart from "@maple/views/charts/chart"
import { ChartRuntimeMessage, LoadChartRuntime, ResolveThemeColors } from "@maple/views/kit/charts/ChartEnv"
import { CostTotalsResponse } from "@maple/domain/http"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Menu, MenuEvents } from "@maple/views/kit/Menu"
import { Array as Arr, Effect, Option, type Scope, Predicate } from "effect"
import { AsyncResult } from "effect/reactivity"
import { assert, describe, expect, it } from "vitest"
import { DEFAULT_QUICK_START_STATE } from "../onboarding/model/quick-start-state"
import { LAB_SOURCES, labTotals } from "../../lab/cost-fixture"
import { GITHUB } from "../code-review/fixture-data"
import { AUTO, homeKey, type Layout } from "../../data/overview-layout"
import { Navigate, RefreshInfraSurfaces, ShowToast } from "../../app-requests"
import { NO_INTEGRATIONS_CONNECTED } from "../../data/infra-surfaces"
import { DropPreview, dropsAfter, HandFocus, HoldFocus, TakeFocus } from "./Customize"
import { DEFAULT_HINT, type FacetsHint } from "./data"
import type { Search } from "./derive"
import { ABSENT, FACETS, OVERVIEW_NOW, PRESENT, SAMPLED_SERIES, SERIES, SNAPSHOT } from "./fixture-data"
import { overviewFixtureProps } from "./fixtures"
import {
	CompleteOverviewReloadSpin,
	ExpireUndo,
	OverviewMessage,
	RefreshOverview,
	ResolveSetupPollWindow,
	RetryOverviewReads,
	SaveFacetsHint,
	SaveLayout,
	SaveSetupState,
	TrackOverview,
} from "./messages"
import { OperatorOverviewNoDeps } from "./OperatorOverview"

const story = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

/** A query's or a Command's args, as a record. */
type Args = Readonly<Record<string, unknown>>
const asArgs = (value: unknown): Args | undefined => (Predicate.isObject(value) ? { ...value } : undefined)

type S = Story.Steps<typeof OperatorOverviewNoDeps>

const facetsAnswer = (
	environments: ReadonlyArray<string>,
	services: ReadonlyArray<string> = FACETS.services,
) => ({
	data: {
		environments: Arr.map(environments, (name) => ({ name, count: 1 })),
		namespaces: [],
		commitShas: [],
		services: Arr.map(services, (name) => ({ name, count: 1 })),
	},
})

/** Answers that only switch the page to Clerk mode. */
const CLERK = { setup: { state: DEFAULT_QUICK_START_STATE, keys: "pending", services: null } } as const

/** The page entered with `hint` stored; the chart library's load is left out. */
const entered = (
	search: Search = {},
	hint: FacetsHint = DEFAULT_HINT,
	isClerk = false,
	isRuntimeFailed = false,
) =>
	Effect.gen(function* () {
		const s = yield* Story.make(
			OperatorOverviewNoDeps,
			overviewFixtureProps("org_story", search, isClerk ? CLERK : {}),
		)
		s.resolve(
			LoadChartRuntime,
			isRuntimeFailed
				? ChartRuntimeMessage.FailedLoadChartRuntime({ reason: "boom" })
				: ChartRuntimeMessage.CompletedLoadChartRuntime(),
		)
		s.loaded("entry", { nowMs: OVERVIEW_NOW, hint })
		return waiting(s)
	})

/** The reads each story already left out, by name and args: a read is left out once per args. */
const leftOut = new WeakMap<object, Set<string>>()

/** Every enabled read without an answer is left out: a step names only what it is about. */
const waiting = (s: S): S => {
	const seen = leftOut.get(s) ?? new Set<string>()
	leftOut.set(s, seen)
	return Arr.reduce(
		Arr.filter(s.queryInfo, (info) => {
			const key = `${info.name}:${JSON.stringify(info.args)}`
			const result = resultOf(s, info.name)
			const isNew =
				info.args !== undefined && (AsyncResult.isInitial(result) || result.waiting) && !seen.has(key)
			if (isNew) seen.add(key)
			return isNew
		}),
		s,
		(steps, info) => steps.keepPending(info.name as never),
	)
}

const resultOf = (s: S, name: string): AsyncResult.AsyncResult<unknown, unknown> => {
	const queries: Readonly<Record<string, AsyncResult.AsyncResult<unknown, unknown>>> = s.queries
	return queries[name] ?? AsyncResult.initial()
}

/** A query's args, `undefined` while it waits on another. */
const argsOf = (s: S, name: string): Args | undefined =>
	asArgs(Option.getOrUndefined(Arr.findFirst(s.queryInfo, (info) => info.name === name))?.args)

const isReading = (s: S, name: string) => argsOf(s, name) !== undefined

/** The setup poll's Subscription is keyed on whether it runs. */
const isPolling = (s: S) => Arr.contains(s.subscriptions, "setup-poll:true")

const pendingArgs = (s: Pick<S, "pending">, name: string): Args | undefined =>
	asArgs(Option.getOrUndefined(Arr.findFirst(s.pending, (run) => run.command.name === name))?.command.args)

const navigationParams = (s: S): URLSearchParams => {
	const args = pendingArgs(s, Navigate.key)
	const url = typeof args === "object" && args !== null && "url" in args ? String(args.url) : ""
	s.resolve(Navigate, Component.noop)
	return new URL(url, "https://app.test").searchParams
}

/** Settles the product event a layout change or a suggestion sends. */
const tracked = (s: S): S => s.resolve(TrackOverview, Component.noop)

const failure = toLoadFailure(new Error("The warehouse is down"))

describe("overview reads", () => {
	it("never queries inaccessible deployments or budget and review settings", () =>
		expect(
			story(
				Effect.gen(function* () {
					const home = {
						layout: { ...AUTO, order: ["deployments", "cost", "reviews"] },
						visits: [],
					} as const
					const props = overviewFixtureProps("org_story", {}, { home })
					const s = yield* Story.make(OperatorOverviewNoDeps, {
						...props,
						context: {
							...props.context,
							overviewViewer: {
								userId: "member",
								telemetry: true,
								deployments: false,
								budgets: false,
								reviews: false,
							},
						},
					})
					s.resolve(LoadChartRuntime, ChartRuntimeMessage.CompletedLoadChartRuntime())
					s.loaded("entry", { nowMs: OVERVIEW_NOW, hint: DEFAULT_HINT })
					s.loaded("home", { key: homeKey("org_story", "member"), state: home })
					s.loaded("costSources", LAB_SOURCES.synced)
					s.loaded("github", GITHUB).pipe(waiting)
					assert.isTrue(isReading(s, "totals"))
					assert.isTrue(isReading(s, "reviews"))
					for (const name of ["deployments", "budgets", "reviewSettings"])
						assert.isFalse(isReading(s, name))
				}),
			),
		).resolves.toBeUndefined())

	it("reads the probes for a saved layout with no card left to show, and keeps its hidden card", () =>
		expect(
			story(
				Effect.gen(function* () {
					const layout = { ...AUTO, order: ["deployments"], suggestions: false } as const
					const home = { layout, visits: [] }
					const key = homeKey("org_story", "member")
					const props = overviewFixtureProps("org_story", {}, { home })
					const s = yield* Story.make(OperatorOverviewNoDeps, {
						...props,
						context: {
							...props.context,
							overviewViewer: {
								userId: "member",
								telemetry: true,
								deployments: false,
								budgets: false,
								reviews: false,
							},
						},
					})
					s.resolve(LoadChartRuntime, ChartRuntimeMessage.CompletedLoadChartRuntime())
					s.loaded("entry", { nowMs: OVERVIEW_NOW, hint: DEFAULT_HINT })
					s.loaded("home", { key, state: home }).pipe(waiting)
					// Deployments is not allowed, so the suggested layout shows and needs the probes.
					assert.isTrue(isReading(s, "costSources"))
					assert.isTrue(isReading(s, "github"))
					s.loaded("costSources", LAB_SOURCES.synced).pipe(waiting)
					// Over the suggested cards a reset has nothing to go back from, and writes nothing.
					s.send(OverviewMessage.RestoredDefaults()).expectNone()
					s.send(OverviewMessage.EditedSection({ id: "telemetry", action: "remove" }))
						.pipe(waiting)
						.expectExact(SaveLayout, TrackOverview, ExpireUndo)
					// The card this viewer cannot see stays saved for when access returns.
					const order = s.model.home.saved?.layout.order ?? []
					expect(order.at(-1)).toBe("deployments")
					expect(order).toContain("cost")
					expect(order).not.toContain("telemetry")
					s.resolve(SaveLayout, OverviewMessage.StoredLayout({ ok: true }))
						.pipe(tracked)
						.keepPending(ExpireUndo)
					// Another layout write ends the Undo, so it cannot bring a dismissed suggestion back.
					s.send(OverviewMessage.DismissedIdea({ idea: "budget" }))
						.pipe(waiting)
						.expectExact(ExpireUndo, SaveLayout, TrackOverview)
					expect(s.model.home.removed).toBeNull()
					s.resolve(SaveLayout, OverviewMessage.StoredLayout({ ok: true })).pipe(tracked)
					s.resolve(ExpireUndo, OverviewMessage.ExpiredUndo({ version: 1 }))
				}),
			),
		).resolves.toBeUndefined())

	it("reports the cards a visit opened on once, after the layout and its probes answered", () =>
		expect(
			story(
				Effect.gen(function* () {
					const home = { layout: AUTO, visits: [] }
					const key = homeKey("org_story", "user_fixture")
					const s = yield* Story.make(
						OperatorOverviewNoDeps,
						overviewFixtureProps("org_story", {}, { home }),
					)
					s.resolve(LoadChartRuntime, ChartRuntimeMessage.CompletedLoadChartRuntime())
					s.loaded("entry", { nowMs: OVERVIEW_NOW, hint: DEFAULT_HINT })
					s.loaded("home", { key, state: home }).pipe(waiting)
					s.loaded("presence", PRESENT).pipe(waiting)
					// Cost has not answered, so the cards may still change.
					expect(pendingArgs(s, TrackOverview.key)).toBeUndefined()
					s.loaded("costSources", LAB_SOURCES.none).pipe(waiting)
					s.loaded("github", GITHUB).pipe(waiting)
					expect(pendingArgs(s, TrackOverview.key)).toMatchObject({
						event: "overview_viewed",
						props: { arranged: false, suggestions: true, setup_offered: "cost" },
					})
					tracked(s)
					s.send(OverviewMessage.SettledHome()).expectNone()
				}),
			),
		).resolves.toBeUndefined())

	it("waits for the saved layout, saves each change at once and only loads visible sections", () =>
		expect(
			story(
				Effect.gen(function* () {
					const layout = { ...AUTO, order: ["reviews"], dismissed: ["budget"] } as const
					const home = { layout, visits: [] }
					const key = homeKey("org_story", "user_fixture")
					const s = yield* Story.make(
						OperatorOverviewNoDeps,
						overviewFixtureProps("org_story", {}, { home }),
					)
					s.resolve(LoadChartRuntime, ChartRuntimeMessage.CompletedLoadChartRuntime())
					s.loaded("entry", {
						nowMs: OVERVIEW_NOW,
						hint: { environment: "staging", preset: "6h", seen: true },
					})
					assert.isFalse(isReading(s, "usage"))
					s.loaded("home", { key, state: home }).pipe(waiting)
					for (const name of [
						"logs",
						"usage",
						"snapshot",
						"series",
						"anomalies",
						"hosts",
						"totals",
						"deployments",
					])
						assert.isFalse(isReading(s, name))
					assert.isTrue(isReading(s, "incidents"))
					// Suggestions are on, so the probe that says cost is not set up still runs.
					assert.isTrue(isReading(s, "costSources"))
					const saved = (next: Partial<Layout>) => {
						expect(pendingArgs(s, SaveLayout.key)).toEqual({
							key,
							layout: { ...layout, ...next },
						})
						s.resolve(SaveLayout, OverviewMessage.StoredLayout({ ok: true })).pipe(tracked)
					}
					s.send(OverviewMessage.EditedSection({ id: "telemetry", action: "add" }))
						.pipe(waiting)
						.expectExact(SaveLayout, TrackOverview)
					expect(pendingArgs(s, TrackOverview.key)).toEqual({
						event: "overview_layout_changed",
						props: { action: "add", card: "telemetry", position: 2 },
					})
					saved({ order: ["reviews", "telemetry"] })
					assert.isTrue(isReading(s, "logs"))
					// The tile it came from is gone, so the new card takes the focus.
					expect(s.model.home.arrived).toBe("telemetry")
					s.send(OverviewMessage.EditedSection({ id: "telemetry", action: "remove" }))
						.pipe(waiting)
						.expectExact(SaveLayout, TrackOverview, ExpireUndo)
					s.keepPending(ExpireUndo)
					saved({ order: ["reviews"] })
					assert.isFalse(isReading(s, "logs"))
					expect(s.model.home.removed).toMatchObject({ id: "telemetry", index: 1 })
					// A timer from an earlier removal leaves this Undo alone.
					s.send(OverviewMessage.ExpiredUndo({ version: 0 })).expectExact(ExpireUndo)
					expect(s.model.home.removed).not.toBeNull()
					s.send(OverviewMessage.UndidRemove())
						.pipe(waiting)
						.expectExact(ExpireUndo, SaveLayout, TrackOverview)
					// Undo starts the telemetry reads again, with the args they had before.
					for (const name of ["usage", "series", "logs"] as const) s.keepPending(name)
					saved({ order: ["reviews", "telemetry"] })
					expect(s.model.home.removed).toBeNull()
					expect(s.model.home.arrived).toBe("telemetry")
					assert.isTrue(isReading(s, "logs"))
					s.resolve(ExpireUndo, OverviewMessage.ExpiredUndo({ version: 1 }))
					s.send(OverviewMessage.EditedSection({ id: "telemetry", action: "earlier" })).expectExact(
						SaveLayout,
						TrackOverview,
					)
					saved({ order: ["telemetry", "reviews"] })
					expect(s.model.home.arrived).toBeNull()
					// The first card cannot move earlier, so nothing is written.
					s.send(OverviewMessage.EditedSection({ id: "telemetry", action: "earlier" })).expectNone()
					s.send(OverviewMessage.ToggledSuggestions())
						.pipe(waiting)
						.expectExact(SaveLayout, TrackOverview)
					saved({ order: ["telemetry", "reviews"], suggestions: false })
					assert.isFalse(isReading(s, "costSources"))
				}),
			),
		).resolves.toBeUndefined())

	it("keeps the Undo count across a return to a parked page, so an old timer cannot end a new Undo", () =>
		expect(
			story(
				Effect.gen(function* () {
					const layout = { ...AUTO, order: ["reviews", "deployments", "telemetry"] } as const
					const home = { layout, visits: [] }
					const key = homeKey("org_story", "user_fixture")
					const s = yield* Story.make(
						OperatorOverviewNoDeps,
						overviewFixtureProps("org_story", {}, { home }),
					)
					s.resolve(LoadChartRuntime, ChartRuntimeMessage.CompletedLoadChartRuntime())
					s.loaded("entry", { nowMs: OVERVIEW_NOW, hint: DEFAULT_HINT })
					s.loaded("home", { key, state: home }).pipe(waiting)
					s.send(OverviewMessage.EditedSection({ id: "deployments", action: "remove" }))
						.pipe(waiting)
						.expectExact(SaveLayout, TrackOverview, ExpireUndo)
					s.resolve(SaveLayout, OverviewMessage.StoredLayout({ ok: true }))
						.pipe(tracked)
						.keepPending(ExpireUndo)
					s.send(OverviewMessage.Revived()).pipe(waiting)
					expect(s.model.home.removed).toBeNull()
					expect(s.model.home.undoVersion).toBe(1)
					s.resolve(RetryOverviewReads, Component.noop).pipe(waiting)
					// Until the layout is read again the page reads for every card, the removed one included.
					s.keepPending("deployments")
					const after = {
						layout: { ...layout, order: ["reviews", "telemetry"] },
						visits: [],
					} as const
					s.loaded("home", { key, state: after }).pipe(waiting)
					// A second removal after the return: the first removal's timer fires and leaves its Undo.
					s.send(OverviewMessage.EditedSection({ id: "telemetry", action: "remove" })).pipe(waiting)
					expect(s.model.home.undoVersion).toBe(2)
					s.resolve(SaveLayout, OverviewMessage.StoredLayout({ ok: true }))
						.pipe(tracked)
						.keepPending(ExpireUndo)
					s.resolve(ExpireUndo, OverviewMessage.ExpiredUndo({ version: 1 })).keepPending(ExpireUndo)
					expect(s.model.home.removed).not.toBeNull()
					s.resolve(ExpireUndo, OverviewMessage.ExpiredUndo({ version: 2 }))
					expect(s.model.home.removed).toBeNull()
				}),
			),
		).resolves.toBeUndefined())

	it("keeps an open preview when a read that lands would lead with another suggestion", () =>
		expect(
			story(
				Effect.gen(function* () {
					const layout = { ...AUTO, order: ["cost", "services"] } as const
					const home = { layout, visits: [] }
					const key = homeKey("org_story", "user_fixture")
					const page = yield* HtmlScene.make(
						OperatorOverviewNoDeps,
						overviewFixtureProps("org_story", {}, { home }),
					)
					page.resolve(LoadChartRuntime, ChartRuntimeMessage.CompletedLoadChartRuntime())
					page.loaded("entry", { nowMs: OVERVIEW_NOW, hint: DEFAULT_HINT })
					page.loaded("home", { key, state: home })
					page.loaded("facets", facetsAnswer(["production"]))
					page.resolve(SaveFacetsHint, OverviewMessage.CompletedSaveFacetsHint())
					page.loaded("snapshot", SNAPSHOT)
					const loadedNow = ["entry", "home", "facets", "snapshot"]
					for (const { name, args } of page.queryInfo)
						if (args !== undefined && !loadedNow.includes(name)) page.keepPending(name as never)
					page.expectMount(ResolveThemeColors({ tokens: THEME_TOKENS }))
					const preview = HtmlLocator.role("group", { name: "Preview" })
					const mapLink = HtmlLocator.role("button", { name: /Explore the service map/ })
					// The suggestion hands the focus to its card's menu if it goes while holding it.
					page.expectMount(HandFocus({ to: "Services options" }))
					page.click(mapLink)
					page.resolve(TrackOverview, Component.noop)
					page.expectMount(HoldFocus({}))
					page.expect(preview).toExist()
					// Spend with no budget lands: the budget suggestion would lead, but the open preview stays.
					page.loaded("costSources", LAB_SOURCES.synced)
					page.loaded("totals", { key: "0:", value: labTotals({ days: 14, filters: undefined }) })
					page.loaded("budgets", { budgets: [] })
					page.expect(preview).toExist()
					const budgetLink = HtmlLocator.role("button", { name: /Preview budget alerts/ })
					page.expect(budgetLink).toBeAbsent()
					page.keepPending("spend")
					// Closed, its link comes back to take the focus, ahead of the suggestion that would lead.
					page.click(HtmlLocator.role("button", { name: "Close preview" }))
					page.expect(mapLink).toExist()
					page.expect(budgetLink).toBeAbsent()
					page.expectMount(TakeFocus({}))
					page.expectMount(HandFocus({ to: "Services options" }))
					page.click(mapLink)
					page.resolve(TrackOverview, Component.noop)
					page.expectMount(HoldFocus({}))
					// The Services card goes, and its preview with it: the page forgets the preview,
					// so Undo brings the card back with the suggestion closed.
					page.childEmit(Menu, "card-menu-services", MenuEvents.SelectedItem({ value: "remove" }))
					page.resolve(SaveLayout, OverviewMessage.StoredLayout({ ok: true }))
						.resolve(TrackOverview, Component.noop)
						.keepPending(ExpireUndo)
					page.mounted(DropPreview({}), OverviewMessage.LostPreview())
					// With the preview forgotten, the suggestion that leads shows on its own card.
					page.expectMount(HandFocus({ to: "Cloud cost options" }))
					page.expectMount(HtmlLocator.role("button", { name: "Undo" }), HoldFocus({}))
					page.click(HtmlLocator.role("button", { name: "Undo" }))
					page.resolve(SaveLayout, OverviewMessage.StoredLayout({ ok: true })).resolve(
						TrackOverview,
						Component.noop,
					)
					page.resolve(ExpireUndo, OverviewMessage.ExpiredUndo({ version: 1 }))
					page.expect(HtmlLocator.role("button", { name: "Reorder Services" })).toExist()
					page.expect(preview).toBeAbsent()
					// The restored card takes the focus, and its reads start again.
					page.expectMount(TakeFocus({}))
					page.keepPending("anomalies").keepPending("series")
				}),
			),
		).resolves.toBeUndefined())

	it("does not compare cost periods billed in more than one currency", () =>
		expect(
			story(
				Effect.gen(function* () {
					const layout = { ...AUTO, order: ["cost", "reviews"] } as const
					const home = { layout, visits: [] }
					const key = homeKey("org_story", "user_fixture")
					const page = yield* HtmlScene.make(
						OperatorOverviewNoDeps,
						overviewFixtureProps("org_story", {}, { home }),
					)
					page.resolve(LoadChartRuntime, ChartRuntimeMessage.CompletedLoadChartRuntime())
					page.loaded("entry", { nowMs: OVERVIEW_NOW, hint: DEFAULT_HINT })
					page.loaded("home", { key, state: home })
					page.loaded("costSources", LAB_SOURCES.synced)
					const totals = labTotals({ days: 14, filters: undefined })
					page.loaded("totals", {
						key: "0:",
						value: new CostTotalsResponse({ ...totals, currencies: ["EUR", "USD"] }),
					})
					const loadedNow = ["entry", "home", "costSources", "totals"]
					for (const { name, args } of page.queryInfo)
						if (args !== undefined && !loadedNow.includes(name)) page.keepPending(name as never)
					page.expectMount(ResolveThemeColors({ tokens: THEME_TOKENS }))
					page.expect(Locator.text("Previous period not compared")).toExist()
					page.expect(Locator.text("vs previous")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined())

	it("puts the controls on the cards and offers hidden and unconnected sections below", () =>
		expect(
			story(
				Effect.gen(function* () {
					const layout = { ...AUTO, order: ["reviews", "web"] } as const
					const home = { layout, visits: [] }
					const key = homeKey("org_story", "user_fixture")
					const page = yield* HtmlScene.make(
						OperatorOverviewNoDeps,
						overviewFixtureProps("org_story", {}, { home }),
					)
					page.resolve(LoadChartRuntime, ChartRuntimeMessage.CompletedLoadChartRuntime())
					page.loaded("entry", { nowMs: OVERVIEW_NOW, hint: DEFAULT_HINT })
					page.loaded("home", { key, state: home })
					page.loaded("costSources", LAB_SOURCES.none)
					for (const { name, args } of page.queryInfo)
						if (
							args !== undefined &&
							name !== "entry" &&
							name !== "home" &&
							name !== "costSources"
						)
							page.keepPending(name as never)
					page.expectMount(ResolveThemeColors({ tokens: THEME_TOKENS }))
					const button = (name: string | RegExp) => HtmlLocator.role("button", { name })
					page.expect(button("Reorder Code reviews")).toExist()
					page.expect(button("Web analytics options")).toExist()
					page.expect(button("Overview options")).toExist()
					page.expect(button("Edit dashboard")).toBeAbsent()
					// Cost answered with no billing source: it is pitched, not offered as an empty card.
					page.expect(HtmlLocator.role("link", { name: /Connect a billing source/ })).toExist()
					page.expect(button("Add Cloud cost")).toBeAbsent()
					page.expect(button("Add Code reviews")).toBeAbsent()
					page.click(button("Add Deployments")).keepPending("deployments")
					page.expect(button("Reorder Deployments")).toExist()
					page.expect(button("Add Deployments")).toBeAbsent()
					page.expectMount(TakeFocus({}))
					page.resolve(SaveLayout, OverviewMessage.StoredLayout({ ok: true })).resolve(
						TrackOverview,
						Component.noop,
					)
				}),
			),
		).resolves.toBeUndefined())

	it("keeps a removed card's add tile out while its Undo stands", () =>
		expect(
			story(
				Effect.gen(function* () {
					const layout = { ...AUTO, order: ["reviews", "deployments"] } as const
					const home = { layout, visits: [] }
					const key = homeKey("org_story", "user_fixture")
					const page = yield* HtmlScene.make(
						OperatorOverviewNoDeps,
						overviewFixtureProps("org_story", {}, { home }),
					)
					page.resolve(LoadChartRuntime, ChartRuntimeMessage.CompletedLoadChartRuntime())
					page.loaded("entry", { nowMs: OVERVIEW_NOW, hint: DEFAULT_HINT })
					page.loaded("home", { key, state: home })
					for (const { name, args } of page.queryInfo)
						if (args !== undefined && name !== "entry" && name !== "home")
							page.keepPending(name as never)
					page.expectMount(ResolveThemeColors({ tokens: THEME_TOKENS }))
					const button = (name: string) => HtmlLocator.role("button", { name })
					page.childEmit(
						Menu,
						"card-menu-deployments",
						MenuEvents.SelectedItem({ value: "remove" }),
					)
					page.resolve(SaveLayout, OverviewMessage.StoredLayout({ ok: true }))
						.resolve(TrackOverview, Component.noop)
						.keepPending(ExpireUndo)
					page.expectMount(HoldFocus({}))
					page.expect(button("Undo")).toExist()
					page.expect(button("Add Deployments")).toBeAbsent()
					page.resolve(ExpireUndo, OverviewMessage.ExpiredUndo({ version: 1 }))
					page.expect(button("Undo")).toBeAbsent()
					page.expect(button("Add Deployments")).toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("the card menu picks both what a card shows and its size", () =>
		expect(
			story(
				Effect.gen(function* () {
					const layout = { ...AUTO, order: ["cost", "reviews"] } as const
					const home = { layout, visits: [] }
					const key = homeKey("org_story", "user_fixture")
					const page = yield* HtmlScene.make(
						OperatorOverviewNoDeps,
						overviewFixtureProps("org_story", {}, { home }),
					)
					page.resolve(LoadChartRuntime, ChartRuntimeMessage.CompletedLoadChartRuntime())
					page.loaded("entry", { nowMs: OVERVIEW_NOW, hint: DEFAULT_HINT })
					page.loaded("home", { key, state: home })
					for (const { name, args } of page.queryInfo)
						if (args !== undefined && name !== "entry" && name !== "home")
							page.keepPending(name as never)
					page.expectMount(ResolveThemeColors({ tokens: THEME_TOKENS }))
					const saved = (cards: Layout["cards"]) => {
						expect(pendingArgs(page, SaveLayout.key)).toEqual({
							key,
							layout: { ...layout, cards },
						})
						page.resolve(SaveLayout, OverviewMessage.StoredLayout({ ok: true })).resolve(
							TrackOverview,
							Component.noop,
						)
					}
					// The card has no control of its own for the view: the menu holds both groups.
					page.expect(HtmlLocator.role("button", { name: "Cloud cost options" })).toExist()
					page.childEmit(Menu, "card-menu-cost", MenuEvents.SelectedRadio({ value: "provider" }))
					saved([{ id: "cost", size: null, view: "provider" }])
					page.childEmit(Menu, "card-menu-cost", MenuEvents.SelectedRadio({ value: "s" }))
					saved([{ id: "cost", size: "s", view: "provider" }])
				}),
			),
		).resolves.toBeUndefined())

	it("reorders by drag, saves a size and a view on the card, and undoes a reset", () =>
		expect(
			story(
				Effect.gen(function* () {
					const layout = { ...AUTO, order: ["reviews", "web"] } as const
					const home = { layout, visits: [] }
					const key = homeKey("org_story", "user_fixture")
					const s = yield* Story.make(
						OperatorOverviewNoDeps,
						overviewFixtureProps("org_story", {}, { home }),
					)
					s.resolve(LoadChartRuntime, ChartRuntimeMessage.CompletedLoadChartRuntime())
					s.loaded("entry", { nowMs: OVERVIEW_NOW, hint: DEFAULT_HINT })
					s.loaded("home", { key, state: home }).pipe(waiting)
					const saved = (next: Layout) => {
						expect(pendingArgs(s, SaveLayout.key)).toEqual({ key, layout: next })
						s.resolve(SaveLayout, OverviewMessage.StoredLayout({ ok: true })).pipe(tracked)
					}
					// A drag that never started on this page moves nothing.
					s.send(OverviewMessage.DraggedOverCard({ id: "web", after: true })).expectNone()
					expect(s.model.home.drop).toBeNull()
					s.send(OverviewMessage.DroppedCard({ target: "web" })).expectNone()
					s.send(OverviewMessage.StartedCardDrag({ id: "reviews" })).expectNone()
					s.send(OverviewMessage.DraggedOverCard({ id: "reviews", after: true })).expectNone()
					expect(s.model.home.drop).toBeNull()
					// On the card right after the dragged one, "before" would move nothing: it lands after.
					s.send(OverviewMessage.DraggedOverCard({ id: "web", after: false })).expectNone()
					expect(s.model.home.drop).toEqual({ id: "web", after: true })
					s.send(OverviewMessage.DroppedCard({ target: "web" })).expectExact(
						SaveLayout,
						TrackOverview,
					)
					const moved: Layout = { ...layout, order: ["web", "reviews"] }
					saved(moved)
					expect(s.model.home.dragging).toBeNull()
					s.send(OverviewMessage.EndedCardDrag()).expectNone()
					s.send(OverviewMessage.ResizedCard({ id: "web", size: "s" })).expectExact(
						SaveLayout,
						TrackOverview,
					)
					const sized: Layout = { ...moved, cards: [{ id: "web", size: "s", view: null }] }
					saved(sized)
					s.send(OverviewMessage.RestoredDefaults())
						.pipe(waiting)
						.expectExact(SaveLayout, TrackOverview, ExpireUndo)
					s.keepPending(ExpireUndo)
					saved(AUTO)
					expect(s.model.home.removed).toMatchObject({ id: null, previous: sized })
					s.send(OverviewMessage.UndidRemove())
						.pipe(waiting)
						.expectExact(ExpireUndo, SaveLayout, TrackOverview)
					s.keepPending("web")
					saved(sized)
					s.resolve(ExpireUndo, OverviewMessage.ExpiredUndo({ version: 1 }))
					s.send(OverviewMessage.PickedCardView({ id: "cost", view: "provider" })).expectExact(
						SaveLayout,
						TrackOverview,
					)
					saved({
						...moved,
						cards: [
							{ id: "web", size: "s", view: null },
							{ id: "cost", size: null, view: "provider" },
						],
					})
					// Closing a preview hands the focus back to the suggestion that opened it.
					s.send(OverviewMessage.PreviewedIdea({ idea: "budget" })).expectExact(TrackOverview)
					expect(pendingArgs(s, TrackOverview.key)).toEqual({
						event: "overview_suggestion_used",
						props: { action: "previewed", idea: "budget" },
					})
					tracked(s)
					expect(s.model.home.returned).toBeNull()
					s.send(OverviewMessage.PreviewedIdea({ idea: null })).expectNone()
					expect(s.model.home.returned).toBe("budget")
					// A refused write turns the caption to this visit only, until one succeeds.
					s.send(OverviewMessage.StoredLayout({ ok: false })).expectExact(ShowToast)
					s.resolve(ShowToast, Component.noop)
					expect(s.model.home.isUnsaved).toBe(true)
					s.send(OverviewMessage.StoredLayout({ ok: true })).expectNone()
					expect(s.model.home.isUnsaved).toBe(false)
				}),
			),
		).resolves.toBeUndefined())

	it("entry reads the clock and hint; the health and chart reads wait for the facets", () =>
		expect(
			story(
				Effect.gen(function* () {
					const s = yield* entered()
					assert.isTrue(isReading(s, "facets"))
					assert.isTrue(isReading(s, "anomalies"))
					assert.isTrue(isReading(s, "usage"))
					assert.isFalse(isReading(s, "snapshot"))
					assert.isFalse(isReading(s, "series"))
					assert.isFalse(isReading(s, "logs"))
				}),
			),
		).resolves.toBeUndefined())

	it("starts scoped reads alongside facets when the link already supplies both defaults", () =>
		expect(
			story(
				Effect.gen(function* () {
					const s = yield* entered({ environment: "staging", timePreset: "6h" })
					assert.isTrue(isReading(s, "facets"))
					for (const name of ["snapshot", "series", "logs"]) {
						assert.deepInclude(argsOf(s, name), { environments: ["staging"] })
					}
				}),
			),
		).resolves.toBeUndefined())

	it("facets with production read health, series and logs for it, and store the hint", () =>
		expect(
			story(
				Effect.gen(function* () {
					const s = yield* entered()
					s.loaded("facets", facetsAnswer(["production", "staging"]))
						.pipe(waiting)
						.expectExact(SaveFacetsHint)
					assert.deepStrictEqual(pendingArgs(s, "overview/SaveFacetsHint"), {
						orgId: "org_story",
						hint: { environment: "production", preset: "24h", seen: true, hasSampling: false },
					})
					s.resolve(SaveFacetsHint, OverviewMessage.CompletedSaveFacetsHint())
					for (const name of ["snapshot", "series", "logs"]) {
						assert.deepInclude(argsOf(s, name), { environments: ["production"] })
					}
				}),
			),
		).resolves.toBeUndefined())

	it("a seen hint reads health beside the facets, filtered by the hinted environment", () =>
		expect(
			story(
				Effect.gen(function* () {
					const s = yield* entered({}, { environment: "staging", preset: "6h", seen: true })
					assert.deepInclude(argsOf(s, "snapshot"), { environments: ["staging"] })
					assert.isTrue(isReading(s, "series"))
				}),
			),
		).resolves.toBeUndefined())

	it("an org of demo services defaults to six hours, and a stored hint that matches is not written again", () =>
		expect(
			story(
				Effect.gen(function* () {
					const s = yield* entered({}, { environment: null, preset: "6h", seen: true })
					s.loaded("facets", facetsAnswer([], ["demo-frontend", "demo-api"])).expectNone()
					const args = argsOf(s, "usage")
					assert.isObject(args)
				}),
			),
		).resolves.toBeUndefined())

	it("the URL's environment wins over the facets default", () =>
		expect(
			story(
				Effect.gen(function* () {
					const s = yield* entered({ environment: "staging" })
					s.loaded("facets", facetsAnswer(["production", "staging"]))
						.pipe(waiting)
						.resolve(SaveFacetsHint, OverviewMessage.CompletedSaveFacetsHint())
					assert.deepInclude(argsOf(s, "snapshot"), { environments: ["staging"] })
				}),
			),
		).resolves.toBeUndefined())

	it("the exact volume is read only while sampling is on over every environment", () =>
		expect(
			story(
				Effect.gen(function* () {
					const s = yield* entered()
					s.loaded("facets", facetsAnswer(["staging"]))
						.pipe(waiting)
						.resolve(SaveFacetsHint, OverviewMessage.CompletedSaveFacetsHint())
					s.loaded("series", SERIES)
					assert.isFalse(isReading(s, "refinement"))
					s.loaded("series", SAMPLED_SERIES)
						.pipe(waiting)
						.resolve(SaveFacetsHint, OverviewMessage.CompletedSaveFacetsHint())
					assert.isTrue(isReading(s, "refinement"))
					const filtered = yield* entered({ environment: "staging" })
					filtered
						.loaded("facets", facetsAnswer(["staging"]))
						.pipe(waiting)
						.resolve(SaveFacetsHint, OverviewMessage.CompletedSaveFacetsHint())
					filtered
						.loaded("series", SAMPLED_SERIES)
						.pipe(waiting)
						.resolve(SaveFacetsHint, OverviewMessage.CompletedSaveFacetsHint())
					assert.isFalse(isReading(filtered, "refinement"))
				}),
			),
		).resolves.toBeUndefined())

	it("a hint that sampled reads the exact volume beside the series; an unsampled answer stops it", () =>
		expect(
			story(
				Effect.gen(function* () {
					const s = yield* entered(
						{},
						{ environment: null, preset: "24h", seen: true, hasSampling: true },
					)
					assert.isTrue(isReading(s, "series"))
					assert.isTrue(isReading(s, "refinement"))
					// The facets agree with the stored hint: nothing to store yet.
					s.loaded("facets", facetsAnswer(["staging"]))
						.pipe(waiting)
						.expectNone()
					s.loaded("series", SERIES).pipe(waiting).expectExact(SaveFacetsHint)
					assert.isFalse(isReading(s, "refinement"))
					assert.deepInclude(pendingArgs(s, "overview/SaveFacetsHint"), {
						hint: { environment: null, preset: "24h", seen: true, hasSampling: false },
					})
					s.resolve(SaveFacetsHint, OverviewMessage.CompletedSaveFacetsHint())
				}),
			),
		).resolves.toBeUndefined())

	it("the log volume carries the pinned namespace", () =>
		expect(
			story(
				Effect.gen(function* () {
					const props = overviewFixtureProps("org_story", {}, {})
					const s = yield* Story.make(OperatorOverviewNoDeps, {
						...props,
						context: { ...props.context, pinnedNamespace: "storefront" },
					})
					s.resolve(LoadChartRuntime, ChartRuntimeMessage.CompletedLoadChartRuntime())
					s.loaded("entry", {
						nowMs: OVERVIEW_NOW,
						hint: { environment: null, preset: "24h", seen: true },
					})
					waiting(s)
					assert.deepInclude(argsOf(s, "logs"), { namespaces: ["storefront"] })
				}),
			),
		).resolves.toBeUndefined())
})

describe("overview retries and reload", () => {
	it("a card's Try again asks its own read again", () =>
		expect(
			story(
				Effect.gen(function* () {
					const s = yield* entered()
					s.send(OverviewMessage.ClickedRetry({ target: "Overview" })).expectExact(
						RetryOverviewReads,
					)
					assert.deepStrictEqual(pendingArgs(s, RetryOverviewReads.key), {
						reads: ["Overview"],
						facets: false,
					})
					s.resolve(RetryOverviewReads, Component.noop)
				}),
			),
		).resolves.toBeUndefined())

	it("the page strip's Try again asks every failed read again, the facets included", () =>
		expect(
			story(
				Effect.gen(function* () {
					const s = yield* entered({}, { environment: null, preset: "24h", seen: true })
					s.loadFailed("facets", failure)
						.loadFailed("series", failure)
						.loadFailed("snapshot", failure)
						.loadFailed("anomalies", failure)
						.loaded("logs", [])
					s.send(OverviewMessage.ClickedRetryPage()).expectExact(RetryOverviewReads)
					assert.deepStrictEqual(pendingArgs(s, RetryOverviewReads.key), {
						reads: ["Snapshot", "Anomalies", "Overview"],
						facets: true,
					})
					s.resolve(RetryOverviewReads, Component.noop)
				}),
			),
		).resolves.toBeUndefined())

	it("Reload re-reads the clock, asks every read again and spins; a stale spin leaves the newer one", () =>
		expect(
			story(
				Effect.gen(function* () {
					const s = yield* entered()
					assert.isFalse(isReading(s, "reloadClock"))
					s.send(OverviewMessage.ClickedReload())
						.pipe(waiting)
						.expectExact(RefreshOverview, CompleteOverviewReloadSpin)
					assert.deepStrictEqual(argsOf(s, "reloadClock"), { refreshVersion: 1, visit: 0 })
					assert.isTrue(s.model.isReloading)
					s.resolve(RefreshOverview, Component.noop).keepPending(CompleteOverviewReloadSpin)
					s.send(OverviewMessage.ClickedReload())
						.pipe(waiting)
						.resolve(RefreshOverview, Component.noop)
					s.resolve(CompleteOverviewReloadSpin, OverviewMessage.CompletedReloadSpin({ version: 1 }))
					assert.isTrue(s.model.isReloading)
					s.resolve(CompleteOverviewReloadSpin, OverviewMessage.CompletedReloadSpin({ version: 2 }))
					assert.isFalse(s.model.isReloading)
				}),
			),
		).resolves.toBeUndefined())

	it("Reload asks the shell which infrastructure sources exist again", () =>
		expect(
			story(
				Effect.gen(function* () {
					const props = overviewFixtureProps("org_story", {}, {})
					const s = yield* Story.make(OperatorOverviewNoDeps, {
						...props,
						context: {
							...props.context,
							infra: {
								presence: null,
								isPresenceFailed: true,
								isConfirmed: false,
								integrations: NO_INTEGRATIONS_CONNECTED,
								remembered: null,
							},
						},
					})
					s.resolve(LoadChartRuntime, ChartRuntimeMessage.CompletedLoadChartRuntime())
					s.loaded("entry", { nowMs: OVERVIEW_NOW, hint: DEFAULT_HINT }).pipe(waiting)
					s.send(OverviewMessage.ClickedReload())
						.pipe(waiting)
						.expectExact(RefreshOverview, CompleteOverviewReloadSpin, RefreshInfraSurfaces)
					s.resolve(RefreshOverview, Component.noop).resolve(RefreshInfraSurfaces, Component.noop)
					s.resolve(CompleteOverviewReloadSpin, OverviewMessage.CompletedReloadSpin({ version: 1 }))
				}),
			),
		).resolves.toBeUndefined())

	it("Reload's clock re-resolves the window unsnapped", () =>
		expect(
			story(
				Effect.gen(function* () {
					const s = yield* entered({}, { environment: null, preset: "1h", seen: true })
					const snapped = argsOf(s, "series")
					s.send(OverviewMessage.ClickedReload())
						.pipe(waiting)
						.resolve(RefreshOverview, Component.noop)
						.keepPending(CompleteOverviewReloadSpin)
					s.loaded("reloadClock", OVERVIEW_NOW + 37_000).pipe(waiting)
					assert.notDeepEqual(argsOf(s, "series"), snapped)
					s.resolve(CompleteOverviewReloadSpin, OverviewMessage.CompletedReloadSpin({ version: 1 }))
				}),
			),
		).resolves.toBeUndefined())

	it("back on a parked page, entry is read again with the open anomalies and presence, and a failed chart library", () =>
		expect(
			story(
				Effect.gen(function* () {
					const s = yield* entered({}, DEFAULT_HINT, false, true)
					assert.strictEqual(s.model.chartRuntime._tag, "Failed")
					s.send(OverviewMessage.Revived()).expectExact(RetryOverviewReads, LoadChartRuntime)
					assert.deepStrictEqual(pendingArgs(s, RetryOverviewReads.key), {
						reads: ["Anomalies", "Presence"],
						facets: false,
					})
					assert.deepInclude(argsOf(s, "entry"), { visit: 1 })
					assert.strictEqual(s.model.chartRuntime._tag, "Loading")
					s.resolve(RetryOverviewReads, Component.noop)
						.resolve(LoadChartRuntime, ChartRuntimeMessage.CompletedLoadChartRuntime())
						.pipe(waiting)
				}),
			),
		).resolves.toBeUndefined())
})

describe("overview navigation", () => {
	it("picking an environment writes it to the URL; All environments leaves it", () =>
		expect(
			story(
				Effect.gen(function* () {
					const s = yield* entered({ environment: "staging" })
					s.send(OverviewMessage.PickedEnvironment({ value: "production" })).expectExact(Navigate)
					assert.strictEqual(navigationParams(s).get("environment"), "production")
					s.send(OverviewMessage.PickedEnvironment({ value: "__all__" })).expectExact(Navigate)
					assert.isFalse(navigationParams(s).has("environment"))
				}),
			),
		).resolves.toBeUndefined())

	it("a drag across a chart opens that span as the window", () =>
		expect(
			story(
				Effect.gen(function* () {
					const s = yield* entered({ timePreset: "24h" })
					s.send(
						OverviewMessage.SelectedChartRange({
							startMs: Date.UTC(2026, 9, 1, 9, 0, 0, 400),
							endMs: Date.UTC(2026, 9, 1, 10),
						}),
					).expectExact(Navigate)
					const params = navigationParams(s)
					assert.strictEqual(params.get("startTime"), "2026-10-01 09:00:00")
					assert.strictEqual(params.get("endTime"), "2026-10-01 10:00:00")
					assert.isFalse(params.has("timePreset"))
				}),
			),
		).resolves.toBeUndefined())

	it("a picked range and a reset write the URL's window", () =>
		expect(
			story(
				Effect.gen(function* () {
					const s = yield* entered({
						startTime: "2026-09-30 00:00:00",
						endTime: "2026-09-30 12:00:00",
					})
					s.send(
						OverviewMessage.PickedTimeRange({
							patch: { startTime: undefined, endTime: undefined, timePreset: "7d" },
						}),
					).expectExact(Navigate)
					assert.strictEqual(navigationParams(s).get("timePreset"), "7d")
					s.send(OverviewMessage.ClickedResetTimeRange()).expectExact(Navigate)
					const params = navigationParams(s)
					assert.isFalse(params.has("startTime"))
					assert.isFalse(params.has("timePreset"))
					// A range wider than the picker allows is refused without a request.
					s.send(OverviewMessage.RejectedTimeRange()).expectNone()
				}),
			),
		).resolves.toBeUndefined())
})

/** Entered in Clerk mode, its stored quick-start state read. */
const withSetup = (state = DEFAULT_QUICK_START_STATE) =>
	Effect.gen(function* () {
		const s = yield* entered({}, DEFAULT_HINT, true)
		s.loaded("quickStart", state)
		return waiting(s)
	})

describe("overview setup checklist", () => {
	it("self-hosted has no card and reads nothing for it", () =>
		expect(
			story(
				Effect.gen(function* () {
					const s = yield* entered()
					assert.isNull(s.model.setup)
					assert.isFalse(isReading(s, "quickStart"))
					assert.isFalse(isReading(s, "setupKeys"))
					assert.isFalse(isReading(s, "setupServices"))
				}),
			),
		).resolves.toBeUndefined())

	it("under Clerk the card reads its keys and the last hour's services", () =>
		expect(
			story(
				Effect.gen(function* () {
					const s = yield* withSetup()
					assert.isTrue(isReading(s, "setupKeys"))
					assert.deepInclude(argsOf(s, "setupServices"), {
						startTime: "2026-10-01 11:00:00",
						endTime: "2026-10-01 12:00:00",
						pinnedNamespace: null,
					})
				}),
			),
		).resolves.toBeUndefined())

	it("a stored dismissal sends none of the card's reads", () =>
		expect(
			story(
				Effect.gen(function* () {
					const s = yield* withSetup({ ...DEFAULT_QUICK_START_STATE, checklistDismissed: true })
					assert.isFalse(isReading(s, "setupKeys"))
					assert.isFalse(isReading(s, "setupServices"))
				}),
			),
		).resolves.toBeUndefined())

	it("dismissing hides the card, saves the state and toasts", () =>
		expect(
			story(
				Effect.gen(function* () {
					const s = yield* withSetup()
					s.send(OverviewMessage.ClickedDismissSetup()).expectExact(SaveSetupState, ShowToast)
					assert.deepInclude(pendingArgs(s, ShowToast.key), {
						type: "success",
						title: "Setup checklist hidden. You can reset it from settings later",
					})
					assert.isTrue(s.model.setup?.state?.checklistDismissed)
					s.resolve(SaveSetupState, OverviewMessage.CompletedSaveSetupState()).resolve(
						ShowToast,
						Component.noop,
					)
					assert.isFalse(isReading(s, "setupServices"))
				}),
			),
		).resolves.toBeUndefined())

	it("the celebration's explore dismisses the card and opens the first real service's traces", () =>
		expect(
			story(
				Effect.gen(function* () {
					const s = yield* withSetup()
					s.loaded("setupServices", [
						{ serviceName: "demo-frontend", spanCount: 3 },
						{ serviceName: "checkout-api", spanCount: 9 },
					])
					s.send(OverviewMessage.ClickedExploreTraces()).expectExact(SaveSetupState, Navigate)
					s.resolve(SaveSetupState, OverviewMessage.CompletedSaveSetupState())
					assert.strictEqual(navigationParams(s).get("services"), '["checkout-api"]')
				}),
			),
		).resolves.toBeUndefined())

	it("collapsing and picking a stack save the state", () =>
		expect(
			story(
				Effect.gen(function* () {
					const s = yield* withSetup()
					s.send(OverviewMessage.ClickedToggleSetup()).expectExact(SaveSetupState)
					s.resolve(SaveSetupState, OverviewMessage.CompletedSaveSetupState())
					assert.isFalse(s.model.setup?.state?.checklistExpanded)
					s.send(OverviewMessage.ClickedFramework({ framework: "python" })).expectExact(
						SaveSetupState,
					)
					s.resolve(SaveSetupState, OverviewMessage.CompletedSaveSetupState())
					assert.strictEqual(s.model.setup?.state?.selectedFramework, "python")
					s.send(OverviewMessage.PickedSetupTab({ value: "agent" })).expectNone()
					assert.strictEqual(s.model.setup?.setupTab, "agent")
				}),
			),
		).resolves.toBeUndefined())

	it("polls while it waits for a real service, and stops once one lands or traces were seen", () =>
		expect(
			story(
				Effect.gen(function* () {
					const s = yield* withSetup()
					s.loaded("presence", ABSENT).loaded("setupServices", [])
					assert.isTrue(isPolling(s))
					s.loaded("setupServices", [{ serviceName: "checkout-api", spanCount: 2 }])
					assert.isFalse(isPolling(s))
					const seen = yield* withSetup()
					seen.loaded("presence", PRESENT).loaded("setupServices", [])
					assert.isFalse(isPolling(seen))
				}),
			),
		).resolves.toBeUndefined())

	it("each poll re-reads the clock and asks for the last hour up to now; a tick during a slow read waits", () =>
		expect(
			story(
				Effect.gen(function* () {
					const s = yield* withSetup()
					// The first read is still out: the tick waits for it.
					s.send(OverviewMessage.TickedSetupPoll()).expectNone()
					s.loaded("presence", ABSENT).loaded("setupServices", [])
					s.send(OverviewMessage.TickedSetupPoll()).expectExact(ResolveSetupPollWindow)
					s.resolve(
						ResolveSetupPollWindow,
						OverviewMessage.ResolvedSetupPollWindow({
							window: { startTime: "2026-10-01 11:05:00", endTime: "2026-10-01 12:05:00" },
						}),
					).pipe(waiting)
					assert.deepInclude(argsOf(s, "setupServices"), { endTime: "2026-10-01 12:05:00" })
				}),
			),
		).resolves.toBeUndefined())

	it("the page strip's Try again also polls a failed setup check", () =>
		expect(
			story(
				Effect.gen(function* () {
					const s = yield* withSetup()
					s.loaded("presence", ABSENT).loadFailed("setupServices", failure)
					s.send(OverviewMessage.ClickedRetryPage()).expectExact(
						RetryOverviewReads,
						ResolveSetupPollWindow,
					)
					s.resolve(RetryOverviewReads, Component.noop)
						.resolve(
							ResolveSetupPollWindow,
							OverviewMessage.ResolvedSetupPollWindow({
								window: { startTime: "2026-10-01 11:01:00", endTime: "2026-10-01 12:01:00" },
							}),
						)
						.pipe(waiting)
				}),
			),
		).resolves.toBeUndefined())

	it("a failed poll keeps the services already found, so the card stays connected and stops polling", () =>
		expect(
			story(
				Effect.gen(function* () {
					const s = yield* withSetup()
					s.loaded("presence", ABSENT).loaded("setupServices", [
						{ serviceName: "checkout-api", spanCount: 4 },
					])
					s.send(
						OverviewMessage.ResolvedSetupPollWindow({
							window: { startTime: "2026-10-01 11:05:00", endTime: "2026-10-01 12:05:00" },
						}),
					).pipe(waiting)
					s.loadFailed("setupServices", failure)
					assert.isFalse(isPolling(s))
				}),
			),
		).resolves.toBeUndefined())

	it("a dismissed card does not poll", () =>
		expect(
			story(
				Effect.gen(function* () {
					const s = yield* withSetup({ ...DEFAULT_QUICK_START_STATE, checklistDismissed: true })
					s.loaded("presence", ABSENT)
					assert.isFalse(isPolling(s))
				}),
			),
		).resolves.toBeUndefined())

	it("a chart's hover state folds into its card's chart Model", () =>
		expect(
			story(
				Effect.gen(function* () {
					const s = yield* entered()
					const before = s.model.charts["throughput"]
					s.send(
						OverviewMessage.GotChartMessage({
							chartId: "throughput",
							message: Chart.Message.ChangedChartTooltip({
								maybeTooltip: Option.some({
									_tag: "Bucket",
									heading: "11:00",
									rows: [
										{ label: "Requests", value: "100", color: "green", dashed: false },
									],
								}),
							}),
						}),
					)
					assert.notDeepEqual(s.model.charts["throughput"], before)
					assert.deepStrictEqual(s.model.charts["latency"], before)
				}),
			),
		).resolves.toBeUndefined())
})

describe("drop side", () => {
	it("lands before a card in its top-left half and after it in the other", () => {
		const box = { width: 400, height: 200 }
		expect(dropsAfter({ ...box, x: 100, y: 50 })).toBe(false)
		expect(dropsAfter({ ...box, x: 300, y: 150 })).toBe(true)
		// The diagonal itself counts as after.
		expect(dropsAfter({ ...box, x: 200, y: 100 })).toBe(true)
		// A box with no size cannot place the pointer, so the drop lands before.
		expect(dropsAfter({ x: 5, y: 5, width: 0, height: 0 })).toBe(false)
	})
})
