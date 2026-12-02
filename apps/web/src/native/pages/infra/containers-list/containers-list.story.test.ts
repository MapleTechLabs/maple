// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// What `/infra/containers` draws and asks for, ported from the Foldkit page's scene tests.
import { Component } from "@effect/ui"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator, Story } from "@effect/ui/testing"
import { Array as Arr, Effect, Option, type Scope } from "effect"
import { assert, describe, expect, it } from "vitest"
import { ReadRememberedFilterSections } from "@maple/views/kit/filters/FilterSections"
import { Navigate } from "../../../app-requests"
import { RefreshInfra, RetryInfraContainers } from "../../../queries/infra"
import { CompleteContainersReloadSpin, ContainersListMessage as Msg, DebounceContainersSearch } from "./def"
import { ContainersListPageNoDeps } from "./ContainersListPage"
import {
	container,
	type ContainerRow,
	type ContainersSearch,
	COUNTS,
	FACETS,
	NOW,
	WINDOW,
} from "./fixture-data"
import { containersFixtureProps } from "./fixtures"

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const WINDOW_ANSWER = { window: WINDOW, nowMs: NOW, locale: "en-US" }

const pageOf = (rows: ReadonlyArray<ContainerRow>, totalCount = rows.length) => ({ data: rows, totalCount })

/** The page's Model steps with the window resolved and every read answered. */
const listed = (rows: ReadonlyArray<ContainerRow>, search: ContainersSearch = {}, totalCount?: number) =>
	Effect.gen(function* () {
		const s = yield* Story.make(ContainersListPageNoDeps, containersFixtureProps("org_acme", search))
		s.resolve(ReadRememberedFilterSections, {})
		s.loaded("window", WINDOW_ANSWER)
		s.loaded("containers", pageOf(rows, totalCount))
		s.loaded("summary", COUNTS)
		s.loaded("facets", FACETS)
		return s
	})

/** The same answers, drawn. */
const drawn = (rows: ReadonlyArray<ContainerRow>, search: ContainersSearch = {}) =>
	Effect.gen(function* () {
		const s = yield* HtmlScene.make(ContainersListPageNoDeps, containersFixtureProps("org_acme", search))
		s.resolve(ReadRememberedFilterSections, {})
		s.loaded("window", WINDOW_ANSWER)
		s.loaded("containers", pageOf(rows))
		s.loaded("summary", COUNTS)
		s.loaded("facets", FACETS)
		return s
	})

type Steps = Effect.Success<ReturnType<typeof listed>>

const argsOf = (s: Steps, name: string): Record<string, unknown> | undefined => {
	const args = Option.getOrUndefined(Arr.findFirst(s.queryInfo, (query) => query.name === name))?.args
	return typeof args === "object" && args !== null ? { ...args } : undefined
}

/** The pending navigation's URL, resolved. */
const navigatedTo = (s: {
	readonly pending: Steps["pending"]
	readonly resolve: (command: typeof Navigate, result: typeof Component.noop) => void
}): string => {
	const args = Option.getOrUndefined(
		Arr.findFirst(s.pending, (pending) => pending.command.name === Navigate.key),
	)?.command.args
	s.resolve(Navigate, Component.noop)
	return typeof args === "object" && args !== null && "url" in args ? String(args.url) : ""
}

describe("containers list", () => {
	it("the window turns on the page, the host and environment scoped summary, and the facets", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* Story.make(
						ContainersListPageNoDeps,
						containersFixtureProps("org_acme", { hostNames: ["h1"], images: ["redis:7"] }),
					)
					s.resolve(ReadRememberedFilterSections, {})
					assert.isUndefined(argsOf(s, "containers"))
					s.loaded("window", WINDOW_ANSWER)
					assert.deepInclude(argsOf(s, "containers"), { images: ["redis:7"], limit: 50, offset: 0 })
					assert.deepInclude(argsOf(s, "summary"), { hostNames: ["h1"] })
					assert.notProperty(argsOf(s, "summary"), "images")
					assert.deepInclude(argsOf(s, "facets"), WINDOW)
					s.keepPending("containers").keepPending("summary").keepPending("facets")
				}),
			),
		).resolves.toBeUndefined())

	it("the server sees the debounced search, not each keystroke", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* listed([container("a", 0.1)])
					s.props((props) => ({ ...props, search: { q: "redis" } }))
					s.send(Msg.ReadQuery({ q: "redis" }))
					s.expectHas(DebounceContainersSearch)
					assert.isUndefined(argsOf(s, "containers")?.["search"])
					s.resolve(DebounceContainersSearch, Msg.ElapsedSearchDebounce({ query: "red" }))
					assert.strictEqual(s.model.debouncedQuery, "")
					s.send(Msg.ElapsedSearchDebounce({ query: "redis" }))
					assert.strictEqual(argsOf(s, "containers")?.["search"], "redis")
					s.keepPending("containers")
				}),
			),
		).resolves.toBeUndefined())

	it("a sort header cycles the direction on its key; a new key starts where it reads best", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* listed([container("a", 0.1)], { sortBy: "cpuPct" })
					s.send(Msg.ClickedSort({ key: "cpuPct" })).expectExact(Navigate)
					assert.strictEqual(navigatedTo(s), "/infra/containers?sortBy=cpuPct&sortDir=asc")
					s.send(Msg.ClickedSort({ key: "containerName" })).expectExact(Navigate)
					assert.strictEqual(navigatedTo(s), "/infra/containers?sortBy=containerName&sortDir=asc")
				}),
			),
		).resolves.toBeUndefined())

	it("facet rows include, narrow to one and exclude through the URL; a chip clears its param", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* listed([container("a", 0.1)], { images: ["redis:7"] })
					s.send(Msg.ClickedOnlyFacetOption({ facet: "hostNames", name: "h1" })).expectExact(
						Navigate,
					)
					assert.include(navigatedTo(s), "hostNames=")
					s.send(Msg.ClickedExcludeFacetOption({ facet: "images", name: "redis:7" })).expectExact(
						Navigate,
					)
					assert.include(navigatedTo(s), "excludedImages=")
					s.send(Msg.RemovedFilterChip({ param: "images" })).expectExact(Navigate)
					assert.strictEqual(navigatedTo(s), "/infra/containers")
				}),
			),
		).resolves.toBeUndefined())

	it("Next reads the next page, and a new filter starts over at the first", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* listed([container("a", 0.1)], {}, 120)
					s.send(Msg.ClickedPage({ direction: 1 }))
					assert.strictEqual(argsOf(s, "containers")?.["offset"], 50)
					s.keepPending("containers")
					s.props((props) => ({ ...props, search: { scope: "stale" } }))
					assert.strictEqual(argsOf(s, "containers")?.["offset"], 0)
					s.keepPending("containers")
				}),
			),
		).resolves.toBeUndefined())

	it("retrying the table refetches only it; Reload re-reads the window and every infra read", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* listed([container("a", 0.1)])
					s.send(Msg.ClickedRetryContainers())
						.expectHas(RetryInfraContainers)
						.resolve(RetryInfraContainers, Component.noop)
					s.send(Msg.ClickedReload())
					assert.isTrue(s.model.isReloading)
					s.expectHas(RefreshInfra).resolve(RefreshInfra, Component.noop)
					s.resolve(CompleteContainersReloadSpin, Msg.CompletedReloadSpin({ version: 1 }))
					assert.isFalse(s.model.isReloading)
					s.keepPending("window")
				}),
			),
		).resolves.toBeUndefined())

	it("an org with no containers shows the Docker setup instead of the table", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn([])
					s.expect(Locator.text("No containers reporting yet")).toHaveCount(1)
					s.expect(HtmlLocator.role("button", { name: "Install the Docker agent" })).toHaveCount(1)
					s.expect(Locator.text("Peak saturation")).toHaveCount(0)
				}),
			),
		).resolves.toBeUndefined())

	it("the setup's button opens the install modal, which closes when it asks", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* listed([])
					s.send(Msg.ClickedOpenInstall())
					assert.isTrue(s.model.isInstallOpen)
					s.send(Msg.ClosedInstall())
					assert.isFalse(s.model.isInstallOpen)
				}),
			),
		).resolves.toBeUndefined())

	it("a scope with no match says so, and Clear all filters keeps only the window", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn([], { scope: "saturated", timePreset: "1h" })
					s.expect(Locator.text("which is good news", { exact: false })).toHaveCount(1)
					s.click(HtmlLocator.role("button", { name: "Clear all filters" })).expectExact(Navigate)
					assert.strictEqual(navigatedTo(s), "/infra/containers?timePreset=1h")
				}),
			),
		).resolves.toBeUndefined())
})
