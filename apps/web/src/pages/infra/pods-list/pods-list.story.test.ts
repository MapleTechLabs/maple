// What `/infra/kubernetes/pods` draws and asks for, ported from the Foldkit page's scene tests.
import { Component } from "effect/ui"
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator, Story } from "effect/ui/testing"
import { ReadRememberedFilterSections } from "@maple/views/kit/filters/FilterSections"
import { Array as Arr, Effect, Option, type Scope } from "effect"
import { assert, describe, expect, it } from "vitest"
import { Navigate } from "../../../app-requests"

import { PODS, type PodsPage } from "../kit/k8s-fixture-data"
import { PodsListMessage as Msg } from "./def"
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
