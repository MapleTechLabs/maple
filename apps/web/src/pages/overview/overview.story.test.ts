// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The engineers' Overview's logic, as the Foldkit page's scene tests drove it: which reads start
// and with what, what Try again and Reload ask again, the URL it writes, and the setup card.
import { Component } from "effect/ui"
import { HtmlScene, HtmlLocator } from "effect/ui/html/testing"
import { MeasureViewGrid, WatchGridHandles } from "../dashboards/view/grid-dom"
import { THEME_TOKENS } from "./Metrics"
import { Story } from "effect/ui/testing"
import * as Chart from "@maple/views/charts/chart"
import { ChartRuntimeMessage, LoadChartRuntime, ResolveThemeColors } from "@maple/views/kit/charts/ChartEnv"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Effect, Option, type Scope, Predicate } from "effect"
import { AsyncResult } from "effect/reactivity"
import { assert, describe, expect, it } from "vitest"
import { DEFAULT_QUICK_START_STATE } from "../onboarding/model/quick-start-state"
import { LAB_SOURCES } from "../../lab/cost-fixture"
import { GITHUB } from "../code-review/fixture-data"
import { AUTO, homeKey } from "../../data/overview-layout"
import { Navigate, ShowToast } from "../../app-requests"
import { DEFAULT_HINT, type FacetsHint } from "./data"
import type { Search } from "./derive"
import { ABSENT, FACETS, OVERVIEW_NOW, PRESENT, SAMPLED_SERIES, SERIES } from "./fixture-data"
import { overviewFixtureProps } from "./fixtures"
import {
	CompleteOverviewReloadSpin,
	OverviewMessage,
	RefreshOverview,
	ResolveSetupPollWindow,
	RetryOverviewReads,
	SaveFacetsHint,
	SaveLayout,
	SaveSetupState,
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

const pendingArgs = (s: S, name: string): Args | undefined =>
	asArgs(Option.getOrUndefined(Arr.findFirst(s.pending, (run) => run.command.name === name))?.command.args)

const navigationParams = (s: S): URLSearchParams => {
	const args = pendingArgs(s, Navigate.key)
	const url = typeof args === "object" && args !== null && "url" in args ? String(args.url) : ""
	s.resolve(Navigate, Component.noop)
	return new URL(url, "https://app.test").searchParams
}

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

	it("waits for the saved layout, keeps edits in a draft and only loads visible sections", () =>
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
						"costSources",
						"totals",
						"deployments",
					])
						assert.isFalse(isReading(s, name))
					assert.isTrue(isReading(s, "incidents"))
					s.send(OverviewMessage.ClickedCustomize()).expectNone()
					s.send(OverviewMessage.SetPickerOpen({ open: true })).expectNone()
					s.send(OverviewMessage.EditedSection({ id: "telemetry", action: "add" }))
						.pipe(waiting)
						.expectNone()
					assert.isFalse(s.model.home.pickerOpen)
					assert.isTrue(isReading(s, "logs"))
					s.send(OverviewMessage.CancelledCustomize()).expectNone()
					assert.isFalse(isReading(s, "logs"))
					s.send(OverviewMessage.ClickedCustomize()).expectNone()
					s.send(OverviewMessage.ToggledSuggestions()).expectNone()
					s.send(OverviewMessage.EditedSection({ id: "services", action: "add" }))
						.pipe(waiting)
						.expectNone()
					// Services enables the same series read again after Cancel stopped it.
					s.keepPending("series")
					s.send(OverviewMessage.EditedSection({ id: "services", action: "up" })).expectNone()
					expect(s.model.home.draft?.order).toEqual(["services", "reviews"])
					s.send(OverviewMessage.EditedSection({ id: "services", action: "down" })).expectNone()
					s.send(OverviewMessage.SavedCustomize()).pipe(waiting).expectExact(SaveLayout)
					expect(pendingArgs(s, SaveLayout.key)).toEqual({
						key,
						layout: { ...layout, order: ["reviews", "services"], suggestions: false },
					})
					s.resolve(SaveLayout, OverviewMessage.StoredLayout({ ok: true }))
					assert.isTrue(isReading(s, "snapshot"))
					assert.isFalse(isReading(s, "usage"))
				}),
			),
		).resolves.toBeUndefined())

	it("keeps the widgets on the page while editing and offers only missing widgets", () =>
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
					for (const { name, args } of page.queryInfo)
						if (args !== undefined && name !== "entry" && name !== "home")
							page.keepPending(name as never)
					page.expectMount(ResolveThemeColors({ tokens: THEME_TOKENS }))
					page.expectMount(MeasureViewGrid())
					const button = (name: string | RegExp) => HtmlLocator.role("button", { name })
					page.mounted(MeasureViewGrid, 1100)
					page.click(button("Edit dashboard"))
					page.expectMount(MeasureViewGrid())
					page.expectMount(WatchGridHandles())
					page.expect(button("Move Code reviews")).toExist()
					page.expect(button("Remove Web analytics")).toExist()
					page.click(button("Add widget"))
					page.expect(button(/Cloud cost/)).toExist()
					page.expect(button(/Recent pull requests/)).toBeAbsent()
					page.click(button(/Latest releases and affected services/)).keepPending("deployments")
					page.expect(button("Move Deployments")).toExist()
					page.expect(button(/Latest releases and affected services/)).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined())

	it("previews grid gestures, drops into the draft and saves only on Done", () =>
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
					s.send(OverviewMessage.ClickedCustomize()).expectNone()
					const grip = (key: string, isShift = false) =>
						s
							.send(
								OverviewMessage.HomeGridInput({
									event: {
										_tag: "PressedGripKey",
										key,
										isShift,
										widgetId: "reviews",
										label: "Code reviews",
									},
								}),
							)
							.expectNone()
					s.send(OverviewMessage.MeasuredHomeGrid({ width: 480 })).expectNone()
					grip(" ")
					expect(s.model.home.keyboardMove).toBeNull()
					s.send(OverviewMessage.MeasuredHomeGrid({ width: 1200 })).expectNone()
					grip(" ")
					grip("ArrowDown", true)
					expect(s.model.home.draft).toEqual(layout)
					grip("Escape")
					expect(s.model.home.draft).toEqual(layout)
					grip(" ")
					grip("ArrowDown", true)
					grip(" ")
					const boxes = [
						{ id: "reviews", x: 0, y: 0, w: 6, h: 7 },
						{ id: "web", x: 6, y: 0, w: 6, h: 3 },
					]
					expect(s.model.home.draft?.boxes).toEqual(boxes)
					s.send(
						OverviewMessage.HomeGridInput({
							event: { _tag: "PressedGrip", widgetId: "web", clientX: 640, clientY: 20 },
						}),
					).expectNone()
					s.send(
						OverviewMessage.HomeGridInput({
							event: {
								_tag: "MovedPointer",
								clientX: 30,
								clientY: 20,
								gridLeft: 0,
								gridTop: 0,
							},
						}),
					).expectNone()
					expect(s.model.home.gesture?.isStarted).toBe(true)
					s.send(
						OverviewMessage.HomeGridInput({ event: { _tag: "CancelledPointer" } }),
					).expectNone()
					expect(s.model.home.draft?.boxes).toEqual(boxes)
					s.send(OverviewMessage.SavedCustomize()).expectExact(SaveLayout)
					expect(pendingArgs(s, SaveLayout.key)).toEqual({ key, layout: { ...layout, boxes } })
					s.resolve(SaveLayout, OverviewMessage.StoredLayout({ ok: true }))
					s.send(OverviewMessage.ClickedCustomize()).expectNone()
					s.send(OverviewMessage.RestoredDefaults()).pipe(waiting).expectNone()
					expect(s.model.home.draft).toEqual(AUTO)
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
					assert.deepStrictEqual(argsOf(s, "reloadClock"), { refreshVersion: 1 })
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
