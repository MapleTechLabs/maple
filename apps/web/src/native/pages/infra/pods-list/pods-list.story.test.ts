// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// What `/infra/kubernetes/pods` draws and asks for, ported from the Foldkit page's scene tests.
import { Component } from "@effect/ui"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator, Story } from "@effect/ui/testing"
import { ReadRememberedFilterSections } from "@maple/views/kit/filters/FilterSections"
import { Array as Arr, Effect, Option, type Scope } from "effect"
import { assert, describe, expect, it } from "vitest"
import { Navigate } from "../../../app-requests"
import { RefreshInfra } from "../../../queries/infra"
import { RetryInfraPods, RetryPodSummary } from "../../../queries/kubernetes"
import { PODS, type PodsPage } from "../kit/k8s-fixture-data"
import { CompletePodsReloadSpin, DebouncePodsSearch, PodsListMessage as Msg } from "./def"
import {
	COUNTS,
	FACETS,
	NOW,
	PEEK_KEY,
	PEEK_SUMMARY,
	type PodsSearch,
	RESTARTS,
	WINDOW,
} from "./fixture-data"
import { podsFixtureProps } from "./fixtures"
import { TrackPodPeekClicks } from "./peek-clicks"
import { TrackPeekKeys } from "./PodPeek"
import { PodsListPageNoDeps } from "./PodsListPage"

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const WINDOW_ANSWER = { window: WINDOW, nowMs: NOW, locale: "en-US" }
const PAGE: PodsPage = { data: PODS, totalCount: PODS.length }

/** The page's Model steps with the window resolved and the list's reads answered. */
const listed = (search: PodsSearch = {}, page: PodsPage = PAGE) =>
	Effect.gen(function* () {
		const s = yield* Story.make(PodsListPageNoDeps, podsFixtureProps("org_acme", search))
		s.resolve(ReadRememberedFilterSections, {})
		s.loaded("window", WINDOW_ANSWER)
		s.loaded("pods", page)
		s.loaded("summary", COUNTS)
		s.loaded("facets", FACETS)
		if (page.data.length > 0) s.loaded("restarts", RESTARTS)
		return s
	})

type Steps = Effect.Success<ReturnType<typeof listed>>

const argsOf = (s: Steps, name: string): Record<string, unknown> | undefined => {
	const args = Option.getOrUndefined(Arr.findFirst(s.queryInfo, (query) => query.name === name))?.args
	return typeof args === "object" && args !== null ? { ...args } : undefined
}

/** The pending navigation's URL and whether it replaces history, resolved. */
const navigatedTo = (s: Steps) => {
	const args = Option.getOrUndefined(
		Arr.findFirst(s.pending, (pending) => pending.command.name === Navigate.key),
	)?.command.args
	s.resolve(Navigate, Component.noop)
	return typeof args === "object" && args !== null ? { ...args } : {}
}

/** Every peek read answered. */
const peekAnswered = (s: Steps) => {
	s.loaded("peekSummary", PEEK_SUMMARY)
	s.loaded("chartRuntime", {})
	s.loaded("themeColors", {})
	Arr.forEach(
		["peekCpuLimit", "peekMemoryLimit", "peekCpuUsage", "peekCpuRequest", "peekMemoryRequest"] as const,
		(name) => s.loaded(name, { rows: [], unit: "percent" }),
	)
}

describe("pods list", () => {
	it("the Ended scope swaps the lifecycle; the other scopes narrow the live fleet", () =>
		expect(
			run(
				Effect.gen(function* () {
					const ended = yield* listed({ scope: "ended" })
					assert.deepInclude(argsOf(ended, "pods"), { lifecycle: "ended", limit: 50, offset: 0 })
					assert.isUndefined(argsOf(ended, "pods")?.["scope"])
					const saturated = yield* listed({ scope: "saturated" })
					assert.deepInclude(argsOf(saturated, "pods"), { lifecycle: "live", scope: "saturated" })
				}),
			),
		).resolves.toBeUndefined())

	it("a loaded page asks for its pods' restarts; the summary is scoped by cluster, env and namespace", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* listed({ namespaces: ["default"], podNames: ["a"] })
					assert.deepInclude(argsOf(s, "restarts"), {
						podNames: Arr.map(PODS, (row) => row.podName),
						limit: 500,
					})
					assert.deepInclude(argsOf(s, "summary"), { namespaces: ["default"] })
					assert.notProperty(argsOf(s, "summary"), "podNames")
				}),
			),
		).resolves.toBeUndefined())

	it("the server sees the debounced search, not each keystroke", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* listed()
					s.props((props) => ({ ...props, search: { q: "api" } }))
					s.send(Msg.ReadQuery({ q: "api" }))
					s.resolve(DebouncePodsSearch, Msg.ElapsedSearchDebounce({ query: "ap" }))
					assert.strictEqual(s.model.debouncedQuery, "")
					s.send(Msg.ElapsedSearchDebounce({ query: "api" }))
					assert.strictEqual(argsOf(s, "pods")?.["search"], "api")
					s.keepPending("pods")
				}),
			),
		).resolves.toBeUndefined())

	it("a plain row click peeks: the row's key goes to the URL", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* listed()
					s.send(Msg.ClickedPeekRow({ key: "shop/payment-1" })).expectExact(Navigate)
					assert.deepInclude(navigatedTo(s), {
						url: "/infra/kubernetes/pods?peek=shop%2Fpayment-1",
						isReplace: false,
					})
				}),
			),
		).resolves.toBeUndefined())

	it("a peeked row reads its summary and five series; retrying re-reads the summary alone", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* listed({ peek: PEEK_KEY })
					assert.deepInclude(argsOf(s, "peekSummary"), {
						podName: PODS[0]?.podName,
						namespace: "default",
					})
					assert.deepInclude(argsOf(s, "peekCpuLimit"), { metric: "cpu_limit" })
					assert.deepInclude(argsOf(s, "peekMemoryRequest"), { metric: "memory_request" })
					peekAnswered(s)
					s.send(Msg.ClickedRetryPeekSummary())
						.expectExact(RetryPodSummary)
						.resolve(RetryPodSummary, Component.noop)
				}),
			),
		).resolves.toBeUndefined())

	it("a step replaces the peek with the next row; closing clears it", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* listed({ peek: PEEK_KEY })
					peekAnswered(s)
					s.send(Msg.StepPeek({ step: 1 })).expectExact(Navigate)
					assert.deepInclude(navigatedTo(s), {
						url: "/infra/kubernetes/pods?peek=default%2Fapi-7f9c8d6b5-q8w2n",
						isReplace: true,
					})
					s.send(Msg.StepPeek({ step: -1 }))
					s.expectNone()
					s.send(Msg.ClosedPeek()).expectExact(Navigate)
					assert.deepInclude(navigatedTo(s), { url: "/infra/kubernetes/pods", isReplace: true })
				}),
			),
		).resolves.toBeUndefined())

	it("the peek counter counts in the browser locale the window read brought", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(
						PodsListPageNoDeps,
						podsFixtureProps("org_acme", { peek: PEEK_KEY }),
					)
					s.resolve(ReadRememberedFilterSections, {})
					s.loaded("window", { ...WINDOW_ANSWER, locale: "ar-EG" })
					s.loaded("pods", PAGE)
					s.loaded("summary", COUNTS)
					s.loaded("facets", FACETS)
					s.loaded("restarts", RESTARTS)
					s.loaded("peekSummary", PEEK_SUMMARY)
					s.keepPending("chartRuntime").keepPending("themeColors")
					Arr.forEach(
						[
							"peekCpuLimit",
							"peekMemoryLimit",
							"peekCpuUsage",
							"peekCpuRequest",
							"peekMemoryRequest",
						] as const,
						(name) => s.keepPending(name),
					)
					s.expect(Locator.text((4).toLocaleString("ar-EG"), { exact: false })).toHaveCount(1)
					s.expectMount(TrackPodPeekClicks({})).expectMount(TrackPeekKeys({}))
				}),
			),
		).resolves.toBeUndefined())

	it("Next reads the next page, and a new filter starts over at the first", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* listed({}, { data: PODS, totalCount: 120 })
					s.send(Msg.ClickedPage({ direction: 1 }))
					assert.strictEqual(argsOf(s, "pods")?.["offset"], 50)
					s.keepPending("pods")
					s.props((props) => ({ ...props, search: { scope: "elevated" } }))
					assert.strictEqual(argsOf(s, "pods")?.["offset"], 0)
					s.keepPending("pods")
				}),
			),
		).resolves.toBeUndefined())

	it("a sort header cycles the direction on its key; a new key starts where it reads best", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* listed()
					s.send(Msg.ClickedSort({ key: "saturation" })).expectExact(Navigate)
					assert.deepInclude(navigatedTo(s), { url: "/infra/kubernetes/pods?sortDir=asc" })
					s.send(Msg.ClickedSort({ key: "podName" })).expectExact(Navigate)
					assert.deepInclude(navigatedTo(s), {
						url: "/infra/kubernetes/pods?sortBy=podName&sortDir=asc",
					})
				}),
			),
		).resolves.toBeUndefined())

	it("retrying the table refetches only it; Reload re-reads every infra read", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* listed()
					s.send(Msg.ClickedRetryPods())
						.expectHas(RetryInfraPods)
						.resolve(RetryInfraPods, Component.noop)
					s.send(Msg.ClickedReload())
					s.expectHas(RefreshInfra).resolve(RefreshInfra, Component.noop)
					s.resolve(CompletePodsReloadSpin, Msg.CompletedReloadSpin({ version: 1 }))
					assert.isFalse(s.model.isReloading)
					s.keepPending("window")
				}),
			),
		).resolves.toBeUndefined())

	it("with nothing live but ended pods, Show ended pods opens the Ended scope", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(PodsListPageNoDeps, podsFixtureProps("org_acme", {}))
					s.resolve(ReadRememberedFilterSections, {})
					s.loaded("window", WINDOW_ANSWER)
					s.loaded("pods", { data: [], totalCount: 0 })
					s.loaded("summary", { ...COUNTS, livePods: 0, endedPods: 3 })
					s.loaded("facets", FACETS)
					s.expect(Locator.text("Nothing running right now")).toHaveCount(1)
					s.click(HtmlLocator.role("button", { name: "Show ended pods" })).expectExact(Navigate)
					s.resolve(Navigate, Component.noop)
				}),
			),
		).resolves.toBeUndefined())

	it("an org with no pods at all shows the Helm setup, whose button opens the install modal", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* listed({}, { data: [], totalCount: 0 })
					s.send(Msg.ClickedOpenInstall())
					assert.isTrue(s.model.isInstallOpen)
					s.send(Msg.ClosedInstall())
					assert.isFalse(s.model.isInstallOpen)
				}),
			),
		).resolves.toBeUndefined())
})
