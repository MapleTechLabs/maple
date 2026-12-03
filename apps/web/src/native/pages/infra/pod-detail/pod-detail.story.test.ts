// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// What `/infra/kubernetes/pods/$podName` draws and asks for, ported from the Foldkit scene test.
import { Component } from "@effect/ui"
import { HtmlScene } from "@effect/ui/html/testing"
import { Locator, Story } from "@effect/ui/testing"
import { Array as Arr, Effect, Option, type Scope } from "effect"
import { assert, describe, expect, it } from "vitest"
import { RefreshInfra } from "../../../queries/infra"
import { RetryPodSummary } from "../../../queries/kubernetes"
import { CompletePodReloadSpin, PodDetailMessage as Msg, PodDetailPageNoDeps } from "./PodDetailPage"
import { NOW, POD_NAME, POD_RESTARTS, type PodDetailSearch, SERIES, SUMMARY, WINDOW } from "./fixture-data"
import { podDetailFixtureProps } from "./fixtures"

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const WINDOW_ANSWER = { window: WINDOW, nowMs: NOW, locale: "en-US" }

const shown = (search: PodDetailSearch = { namespace: "default" }) =>
	Effect.gen(function* () {
		const s = yield* Story.make(PodDetailPageNoDeps, podDetailFixtureProps("org_acme", search))
		s.loaded("chartRuntime", {})
		s.loaded("themeColors", {})
		s.loaded("window", WINDOW_ANSWER)
		s.loaded("summary", SUMMARY)
		s.loaded("restarts", POD_RESTARTS)
		s.loaded("series", SERIES)
		return s
	})

type Steps = Effect.Success<ReturnType<typeof shown>>

const argsOf = (s: Steps, name: string): Record<string, unknown> | undefined => {
	const args = Option.getOrUndefined(Arr.findFirst(s.queryInfo, (query) => query.name === name))?.args
	return typeof args === "object" && args !== null ? { ...args } : undefined
}

describe("kubernetes pod", () => {
	it("the window reads the summary, the selected metric and the pod's restarts in its namespace", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* shown()
					assert.deepInclude(argsOf(s, "summary"), { podName: POD_NAME, namespace: "default" })
					assert.deepInclude(argsOf(s, "restarts"), { podNames: [POD_NAME], namespace: "default" })
					assert.deepInclude(argsOf(s, "series"), { metric: "cpu_usage", namespace: "default" })
				}),
			),
		).resolves.toBeUndefined())

	it("after a Reload a namespace change reads under the kept window", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* shown()
					s.send(Msg.ClickedReload())
					s.expectHas(RefreshInfra).resolve(RefreshInfra, Component.noop)
					s.resolve(CompletePodReloadSpin, Msg.CompletedReloadSpin({ version: 1 }))
					s.loaded("window", WINDOW_ANSWER)
					const windowArgs = argsOf(s, "window")
					s.props((props) => ({ ...props, search: { namespace: "shop" } }))
					assert.deepStrictEqual(argsOf(s, "window"), windowArgs)
					assert.deepInclude(argsOf(s, "summary"), { namespace: "shop", ...WINDOW })
					s.keepPending("summary").keepPending("restarts").keepPending("series")
				}),
			),
		).resolves.toBeUndefined())

	it("a metric tab reads that metric's series; Try again re-reads the summary alone", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* shown()
					s.send(Msg.ClickedMetric({ metric: "memory_limit" }))
					assert.strictEqual(argsOf(s, "series")?.["metric"], "memory_limit")
					s.loaded("series", SERIES)
					s.send(Msg.ClickedRetrySummary())
						.expectExact(RetryPodSummary)
						.resolve(RetryPodSummary, Component.noop)
				}),
			),
		).resolves.toBeUndefined())

	it("restarted containers get their own table", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(
						PodDetailPageNoDeps,
						podDetailFixtureProps("org_acme", { namespace: "default" }),
					)
					s.loaded("window", WINDOW_ANSWER)
					s.loaded("summary", SUMMARY)
					s.loaded("restarts", POD_RESTARTS)
					s.keepPending("series").keepPending("chartRuntime").keepPending("themeColors")
					s.expect(Locator.text("Container restarts")).toHaveCount(1)
					s.expect(Locator.text("OOMKilled", { exact: true })).toHaveCount(1)
				}),
			),
		).resolves.toBeUndefined())
})
