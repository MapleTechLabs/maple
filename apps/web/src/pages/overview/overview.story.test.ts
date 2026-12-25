// The engineers' Overview's logic, as the Foldkit page's scene tests drove it: which reads start
// and with what, what Try again and Reload ask again, the URL it writes, and the setup card.
import { Component } from "effect/ui"
import { HtmlScene, HtmlLocator } from "effect/ui/html/testing"
import { THEME_TOKENS } from "./Metrics"
import { Locator, Story } from "effect/ui/testing"

import { ChartRuntimeMessage, LoadChartRuntime, ResolveThemeColors } from "@maple/views/kit/charts/ChartEnv"
import { CostTotalsResponse } from "@maple/domain/http"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Menu, MenuEvents } from "@maple/views/kit/Menu"
import { Array as Arr, Effect, Option, type Scope, Predicate, String as Str } from "effect"
import { AsyncResult } from "effect/reactivity"
import { assert, describe, expect, it } from "vitest"
import { DEFAULT_QUICK_START_STATE } from "../onboarding/model/quick-start-state"
import { LAB_SOURCES, labTimeseries, labTotals } from "../../lab/cost-fixture"
import { GITHUB } from "../code-review/fixture-data"
import { AUTO, homeKey, type Layout } from "../../data/overview-layout"
import { Navigate, RefreshInfraSurfaces, ShowToast } from "../../app-requests"
import { NO_INTEGRATIONS_CONNECTED } from "../../data/infra-surfaces"
import { DropPreview, HandFocus, HoldFocus, RememberHeights, TakeFocus } from "./Customize"
import { DEFAULT_HINT, type FacetsHint } from "./data"
import type { Search } from "./derive"
import { ABSENT, FACETS, OVERVIEW_NOW, PRESENT, SNAPSHOT } from "./fixture-data"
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
	SaveShown,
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
	it("never queries inaccessible deployments or budget and review settings", async () => {
		await expect(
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
		).resolves.toBeUndefined()

		// keeps an open preview when a read that lands would lead with another suggestion
		await expect(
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
					page.expectMount(RememberHeights({ storageKey: key }))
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
					page.expect(HtmlLocator.role("button", { name: "Services options" })).toExist()
					page.expect(preview).toBeAbsent()
					// The restored card takes the focus, and its reads start again.
					page.expectMount(TakeFocus({}))
					page.keepPending("anomalies").keepPending("series")
				}),
			),
		).resolves.toBeUndefined()
	})

	it("does not compare cost periods billed in more than one currency", async () => {
		await expect(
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
					page.loaded("spend", {
						key: "0:provider",
						value: labTimeseries({ days: 14, filters: undefined, limit: 3, groupBy: "provider" }),
					})
					const loadedNow = ["entry", "home", "costSources", "totals", "spend"]
					for (const { name, args } of page.queryInfo)
						if (args !== undefined && !loadedNow.includes(name)) page.keepPending(name as never)
					page.expectMount(ResolveThemeColors({ tokens: THEME_TOKENS }))
					page.expectMount(RememberHeights({ storageKey: key }))
					page.expect(Locator.text("Previous period not compared")).toExist()
					page.expect(Locator.text("vs previous")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()

		// puts the controls on the cards and offers hidden and unconnected sections below
		await expect(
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
					// What is not set up is offered only once every probe has answered.
					page.loaded("costSources", LAB_SOURCES.none)
						.loaded("github", GITHUB)
						.loaded("presence", PRESENT)
					for (const { name, args } of page.queryInfo)
						if (
							args !== undefined &&
							name !== "entry" &&
							name !== "home" &&
							name !== "costSources" &&
							name !== "github" &&
							name !== "presence"
						)
							page.keepPending(name as never)
					page.expectMount(ResolveThemeColors({ tokens: THEME_TOKENS }))
					page.expectMount(RememberHeights({ storageKey: key }))
					const button = (name: string | RegExp) => HtmlLocator.role("button", { name })
					// Two cards share the side column. Each can move past the other.
					page.expect(button("Reorder Code reviews")).toExist()
					page.expect(button("Web analytics options")).toExist()
					page.expect(button("Overview options")).toExist()
					page.expect(button("Edit dashboard")).toBeAbsent()
					// Cost answered with no billing source: it is pitched, not offered as an empty card.
					page.expect(HtmlLocator.role("link", { name: /Connect a billing source/ })).toExist()
					page.expect(button("Add Cloud cost")).toBeAbsent()
					page.expect(button("Add Code reviews")).toBeAbsent()
					page.resolve(TrackOverview, Component.noop)
					page.click(button("Add Deployments")).keepPending("deployments")
					page.expect(button("Deployments options")).toExist()
					// Alone in the wide column, it has nowhere to go and takes the focus on its title.
					page.expect(button("Reorder Deployments")).toBeAbsent()
					page.expect(button("Add Deployments")).toBeAbsent()
					page.expectMount(TakeFocus({}))
					page.resolve(SaveLayout, OverviewMessage.StoredLayout({ ok: true })).resolve(
						TrackOverview,
						Component.noop,
					)
				}),
			),
		).resolves.toBeUndefined()

		// keeps a removed card's add tile out while its Undo stands
		await expect(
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
					page.loaded("costSources", LAB_SOURCES.none)
						.loaded("github", GITHUB)
						.loaded("presence", PRESENT)
					page.resolve(TrackOverview, Component.noop)
					const loadedNow = ["entry", "home", "costSources", "github", "presence"]
					for (const { name, args } of page.queryInfo)
						if (args !== undefined && !loadedNow.includes(name)) page.keepPending(name as never)
					page.expectMount(ResolveThemeColors({ tokens: THEME_TOKENS }))
					page.expectMount(RememberHeights({ storageKey: key }))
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
		).resolves.toBeUndefined()
	})

	it("the card menu picks what a card shows", () =>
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
					page.expectMount(RememberHeights({ storageKey: key }))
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
					// The card has no control of its own for the view: the menu holds it.
					page.expect(HtmlLocator.role("button", { name: "Cloud cost options" })).toExist()
					page.childEmit(Menu, "card-menu-cost", MenuEvents.SelectedRadio({ value: "provider" }))
					saved([{ id: "cost", size: null, view: "provider" }])
				}),
			),
		).resolves.toBeUndefined())

	it("reorders by drag within a column, saves a view on the card, and undoes a reset", async () => {
		await expect(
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
					// The other column takes no drop: a card stays in its own.
					s.send(OverviewMessage.DraggedOverCard({ id: "services", after: true })).expectNone()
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
					expect(s.model.home.announcement).toBe("Moved Code reviews to position 2 of 2")
					s.send(OverviewMessage.RestoredDefaults())
						.pipe(waiting)
						.expectExact(SaveLayout, TrackOverview, ExpireUndo)
					s.keepPending(ExpireUndo)
					saved(AUTO)
					expect(s.model.home.removed).toMatchObject({ id: null, previous: moved })
					s.send(OverviewMessage.UndidRemove())
						.pipe(waiting)
						.expectExact(ExpireUndo, SaveLayout, TrackOverview)
					s.keepPending("web")
						.keepPending("reviewStats")
						.keepPending("reviews")
						.keepPending("reviewSettings")
					saved(moved)
					s.resolve(ExpireUndo, OverviewMessage.ExpiredUndo({ version: 1 }))
					s.send(OverviewMessage.PickedCardView({ id: "cost", view: "provider" })).expectExact(
						SaveLayout,
						TrackOverview,
					)
					saved({
						...moved,
						cards: [{ id: "cost", size: null, view: "provider" }],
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
		).resolves.toBeUndefined()

		// starts scoped reads alongside facets when the link already supplies both defaults
		await expect(
			story(
				Effect.gen(function* () {
					const s = yield* entered({ environment: "staging", timePreset: "6h" })
					assert.isTrue(isReading(s, "facets"))
					for (const name of ["snapshot", "series", "logs"]) {
						assert.deepInclude(argsOf(s, name), { environments: ["staging"] })
					}
				}),
			),
		).resolves.toBeUndefined()

		// an org of demo services defaults to six hours, and a stored hint that matches is not written again
		await expect(
			story(
				Effect.gen(function* () {
					const s = yield* entered({}, { environment: null, preset: "6h", seen: true })
					s.loaded("facets", facetsAnswer([], ["demo-frontend", "demo-api"])).expectNone()
					const args = argsOf(s, "usage")
					assert.isObject(args)
				}),
			),
		).resolves.toBeUndefined()
	})

	describe("a first visit, with no stored hint", () => {
		const shown = ["snapshot", "series", "logs"]
		const warmed = ["warmSnapshot", "warmSeries", "warmLogs"]
		const allArgs = (s: S, names: ReadonlyArray<string>) => Arr.map(names, (name) => argsOf(s, name))
		const none = [undefined, undefined, undefined]
		/** Entered, with every likely read answered before the facets. */
		const warmedFirst = (search: Search = {}) =>
			Effect.map(entered(search), (s) =>
				s.loaded("warmSnapshot", SNAPSHOT).loaded("warmSeries", []).loaded("warmLogs", []),
			)
		const facetsLand = (s: S, answer: ReturnType<typeof facetsAnswer>) =>
			s
				.loaded("facets", answer)
				.resolve(SaveFacetsHint, OverviewMessage.CompletedSaveFacetsHint())
				.pipe(waiting)

		it("reads production beside the facets, and shows none of it until they answer", () =>
			story(
				Effect.gen(function* () {
					const s = yield* warmedFirst()
					for (const name of warmed)
						expect(argsOf(s, name)).toMatchObject({ environments: ["production"] })
					expect(allArgs(s, shown)).toEqual(none)
					for (const name of shown) assert.isTrue(AsyncResult.isInitial(resultOf(s, name)))
				}),
			))

		it("an org with production asks for exactly the reads already started", () =>
			story(
				Effect.gen(function* () {
					const s = yield* warmedFirst()
					const started = allArgs(s, warmed)
					facetsLand(s, facetsAnswer(["staging", "production"]))
					expect(allArgs(s, shown)).toEqual(started)
					expect(allArgs(s, warmed)).toEqual(none)
				}),
			))

		it("an org without production never shows the guess and reads every environment", () =>
			story(
				Effect.gen(function* () {
					const s = yield* warmedFirst()
					facetsLand(s, facetsAnswer(["staging"]))
					for (const name of shown) {
						assert.isTrue(isReading(s, name))
						expect(argsOf(s, name)?.["environments"]).toBeUndefined()
						assert.isTrue(AsyncResult.isInitial(resultOf(s, name)))
					}
					expect(allArgs(s, warmed)).toEqual(none)
				}),
			))

		it("an org of demo services moves to its six hour window", () =>
			story(
				Effect.gen(function* () {
					const s = yield* warmedFirst()
					const guess = argsOf(s, "warmSeries")
					facetsLand(s, facetsAnswer(["production"], ["demo-api"]))
					expect(argsOf(s, "series")?.["endTime"]).toBe(guess?.["endTime"])
					expect(argsOf(s, "series")?.["startTime"]).not.toBe(guess?.["startTime"])
					assert.isTrue(AsyncResult.isInitial(resultOf(s, "series")))
				}),
			))

		it("a failed environment list reads every environment, as before", () =>
			story(
				Effect.gen(function* () {
					const s = yield* warmedFirst()
					s.loadFailed("facets", failure)
						.resolve(SaveFacetsHint, OverviewMessage.CompletedSaveFacetsHint())
						.pipe(waiting)
					for (const name of shown) expect(argsOf(s, name)?.["environments"]).toBeUndefined()
					for (const name of shown) assert.isTrue(isReading(s, name))
				}),
			))

		it("keeps the environment the link names", () =>
			story(
				Effect.gen(function* () {
					const s = yield* warmedFirst({ environment: "staging" })
					for (const name of warmed)
						expect(argsOf(s, name)).toMatchObject({ environments: ["staging"] })
				}),
			))

		it("a stored hint needs no guess", () =>
			story(
				Effect.gen(function* () {
					const s = yield* entered({}, { environment: null, preset: "24h", seen: true })
					expect(allArgs(s, warmed)).toEqual(none)
					for (const name of shown) assert.isTrue(isReading(s, name))
				}),
			))
	})

	it("opens on the cards the last visit settled on, before any probe answers", () =>
		expect(
			story(
				Effect.gen(function* () {
					const home = { layout: AUTO, visits: [], shown: ["web", "errors"] } as const
					const key = homeKey("org_story", "user_fixture")
					const s = yield* Story.make(
						OperatorOverviewNoDeps,
						overviewFixtureProps("org_story", {}, { home }),
					)
					s.resolve(LoadChartRuntime, ChartRuntimeMessage.CompletedLoadChartRuntime())
					s.loaded("entry", { nowMs: OVERVIEW_NOW, hint: DEFAULT_HINT })
					s.loaded("home", { key, state: home }).pipe(waiting)
					for (const name of ["web", "errors"]) assert.isTrue(isReading(s, name))
					for (const name of ["totals", "reviews", "snapshot"]) assert.isFalse(isReading(s, name))
					// The probes rank other cards first: those wait for the next visit, and nothing moves now.
					s.loaded("costSources", LAB_SOURCES.synced)
						.loaded("github", GITHUB)
						.loaded("presence", PRESENT)
						.pipe(waiting, tracked)
					s.send(OverviewMessage.RankedCards()).expectExact(SaveShown)
					expect(pendingArgs(s, SaveShown.key)).toEqual({
						key,
						shown: ["services", "infra", "cost", "reviews"],
					})
					s.resolve(SaveShown, Component.noop)
					expect(s.model.home.shown).toEqual(["web", "errors"])
					assert.isFalse(isReading(s, "totals"))
				}),
			),
		).resolves.toBeUndefined())

	it("a return keeps the cards on screen when a failed probe left one out of the ranking", () =>
		expect(
			story(
				Effect.gen(function* () {
					const home = { layout: AUTO, visits: [], shown: ["cost", "services"] } as const
					const s = yield* Story.make(
						OperatorOverviewNoDeps,
						overviewFixtureProps("org_story", {}, { home }),
					)
					s.resolve(LoadChartRuntime, ChartRuntimeMessage.CompletedLoadChartRuntime())
					s.loaded("entry", { nowMs: OVERVIEW_NOW, hint: DEFAULT_HINT })
					s.loaded("home", { key: homeKey("org_story", "user_fixture"), state: home })
					s.loadFailed("costSources", failure).loaded("github", GITHUB)
					s.loaded("presence", PRESENT).pipe(waiting, tracked)
					s.send(OverviewMessage.Revived()).pipe(waiting)
					// The ranking without Cost is not taken, so the stored one still decides the cards.
					expect(s.model.home.shown).toBeNull()
					s.resolve(RetryOverviewReads, Component.noop)
				}),
			),
		).resolves.toBeUndefined())

	it("writes no layout before the stored one is read", () =>
		expect(
			story(
				Effect.gen(function* () {
					const layout = { ...AUTO, order: ["web", "cost"] } as const
					const home = { layout, visits: [] }
					const s = yield* Story.make(
						OperatorOverviewNoDeps,
						overviewFixtureProps("org_story", {}, { home }),
					)
					s.resolve(LoadChartRuntime, ChartRuntimeMessage.CompletedLoadChartRuntime())
					s.loaded("entry", { nowMs: OVERVIEW_NOW, hint: DEFAULT_HINT }).pipe(waiting)
					s.send(OverviewMessage.ToggledSuggestions()).expectNone()
					s.send(OverviewMessage.RestoredSuggestions()).expectNone()
					s.loaded("home", { key: homeKey("org_story", "user_fixture"), state: home }).pipe(waiting)
					s.send(OverviewMessage.ToggledSuggestions()).expectExact(SaveLayout, TrackOverview)
					expect(pendingArgs(s, SaveLayout.key)).toMatchObject({
						layout: { ...layout, suggestions: false },
					})
					s.resolve(SaveLayout, OverviewMessage.StoredLayout({ ok: true })).pipe(tracked, waiting)
				}),
			),
		).resolves.toBeUndefined())

	it("a reset waits for the probes the saved layout skipped", () =>
		expect(
			story(
				Effect.gen(function* () {
					const layout = { ...AUTO, order: ["services", "telemetry"], suggestions: false } as const
					const home = { layout, visits: [], shown: ["services"] } as const
					const s = yield* Story.make(
						OperatorOverviewNoDeps,
						overviewFixtureProps("org_story", {}, { home }),
					)
					s.resolve(LoadChartRuntime, ChartRuntimeMessage.CompletedLoadChartRuntime())
					s.loaded("entry", { nowMs: OVERVIEW_NOW, hint: DEFAULT_HINT })
					s.loaded("home", { key: homeKey("org_story", "user_fixture"), state: home })
					s.loaded("presence", PRESENT).pipe(waiting, tracked)
					assert.isFalse(isReading(s, "costSources"))
					s.send(OverviewMessage.RestoredDefaults())
						.pipe(waiting)
						.expectExact(SaveLayout, TrackOverview, ExpireUndo)
					s.resolve(SaveLayout, OverviewMessage.StoredLayout({ ok: true }))
						.pipe(tracked)
						.keepPending(ExpireUndo)
					expect(s.model.home.shown).toEqual([])
					s.loaded("costSources", LAB_SOURCES.synced).loaded("github", GITHUB).pipe(waiting)
					s.send(OverviewMessage.RankedCards()).expectExact(ExpireUndo, SaveShown)
					s.resolve(SaveShown, Component.noop)
					expect(s.model.home.shown).toEqual(["services", "infra", "cost", "reviews"])
					s.resolve(ExpireUndo, OverviewMessage.ExpiredUndo({ version: 1 })).pipe(waiting)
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

	it("Reload asks for a failed environment list again", () =>
		expect(
			story(
				Effect.gen(function* () {
					const s = yield* entered()
					s.loadFailed("facets", failure)
						.resolve(SaveFacetsHint, OverviewMessage.CompletedSaveFacetsHint())
						.pipe(waiting)
					s.send(OverviewMessage.ClickedReload()).pipe(waiting)
					expect(pendingArgs(s, RetryOverviewReads.key)).toEqual({ reads: [], facets: true })
					s.resolve(RefreshOverview, Component.noop).resolve(RetryOverviewReads, Component.noop)
					s.resolve(CompleteOverviewReloadSpin, OverviewMessage.CompletedReloadSpin({ version: 1 }))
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

it("overview setup checklist", async () => {
	// the celebration's explore dismisses the card and opens the first real service's traces
	await expect(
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
	).resolves.toBeUndefined()

	// dismissing the waiting card ranks the same cards anew, which keeps them for the next visit
	await expect(
		story(
			Effect.gen(function* () {
				const home = { layout: AUTO, visits: [] }
				const s = yield* Story.make(
					OperatorOverviewNoDeps,
					overviewFixtureProps("org_story", {}, { ...CLERK, home }),
				)
				const ranking = () => Arr.findFirst(s.subscriptions, Str.startsWith("ranked-cards:"))
				s.resolve(LoadChartRuntime, ChartRuntimeMessage.CompletedLoadChartRuntime())
				s.loaded("entry", { nowMs: OVERVIEW_NOW, hint: DEFAULT_HINT })
				s.loaded("quickStart", DEFAULT_QUICK_START_STATE)
				s.loaded("home", { key: homeKey("org_story", "user_fixture"), state: home })
				s.loaded("costSources", LAB_SOURCES.synced).loaded("github", GITHUB)
				s.loaded("presence", ABSENT).pipe(tracked).loaded("setupServices", []).pipe(waiting)
				const held = Option.getOrThrow(ranking())
				expect(held).toContain("waiting:")
				s.send(OverviewMessage.RankedCards()).expectNone()
				// a reset while it waits drops the order an earlier visit kept
				s.send(OverviewMessage.PickedCardView({ id: "services", view: "slowest" })).pipe(waiting)
				s.resolve(SaveLayout, OverviewMessage.StoredLayout({ ok: true })).pipe(tracked)
				s.send(OverviewMessage.RestoredDefaults()).pipe(waiting)
				expect(pendingArgs(s, SaveShown.key)).toMatchObject({ shown: [] })
				s.resolve(SaveShown, Component.noop)
				s.resolve(SaveLayout, OverviewMessage.StoredLayout({ ok: true })).pipe(tracked)
				s.resolve(ExpireUndo, OverviewMessage.ExpiredUndo({ version: 1 }))
				s.send(OverviewMessage.ClickedDismissSetup()).pipe(waiting)
				s.resolve(SaveSetupState, OverviewMessage.CompletedSaveSetupState())
				s.resolve(ShowToast, Component.noop)
				expect(Option.getOrThrow(ranking())).toBe(Str.replace("waiting:", "settled:")(held))
				s.send(OverviewMessage.RankedCards()).expectExact(SaveShown)
				s.resolve(SaveShown, Component.noop)
			}),
		),
	).resolves.toBeUndefined()

	// polls while it waits for a real service, and stops once one lands or traces were seen
	await expect(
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
	).resolves.toBeUndefined()

	// the page strip's Try again also polls a failed setup check
	await expect(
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
	).resolves.toBeUndefined()
})
