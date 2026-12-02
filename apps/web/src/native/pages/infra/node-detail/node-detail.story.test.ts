// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// What `/infra/kubernetes/nodes/$nodeName` draws and asks for, ported from the Foldkit scene test.
import { Component } from "@effect/ui"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator, Story } from "@effect/ui/testing"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { failureSentence } from "@maple/views/ui/error-state.helpers"
import { Array as Arr, Effect, Option, type Scope } from "effect"
import { assert, describe, expect, it } from "vitest"
import { RefreshInfra } from "../../../queries/infra"
import { PODS_PAGE } from "../kit/k8s-fixture-data"
import { CompleteNodeReloadSpin, NodeDetailMessage as Msg, NodeDetailPageNoDeps } from "./NodeDetailPage"
import { NODE_NAME, NOW, SERIES, SUMMARY, WINDOW } from "./fixture-data"
import { nodeDetailFixtureProps } from "./fixtures"

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const WINDOW_ANSWER = { window: WINDOW, nowMs: NOW, locale: "en-US" }
const PODS_FAILURE = { ...toLoadFailure(new Error("boom")), message: "The pods read timed out." }

const shown = () =>
	Effect.gen(function* () {
		const s = yield* Story.make(NodeDetailPageNoDeps, nodeDetailFixtureProps("org_acme", {}))
		s.loaded("chartRuntime", {})
		s.loaded("themeColors", {})
		s.loaded("window", WINDOW_ANSWER)
		s.loaded("summary", SUMMARY)
		s.loaded("pods", PODS_PAGE)
		s.loaded("series", SERIES)
		return s
	})

/** Drawn with the window and summary answered; the chart stays loading, the pods read is the test's. */
const drawn = () =>
	Effect.gen(function* () {
		const s = yield* HtmlScene.make(NodeDetailPageNoDeps, nodeDetailFixtureProps("org_acme", {}))
		s.loaded("window", WINDOW_ANSWER)
		s.loaded("summary", SUMMARY)
		s.keepPending("series").keepPending("chartRuntime").keepPending("themeColors")
		return s
	})

type Steps = Effect.Success<ReturnType<typeof shown>>

const argsOf = (s: Steps, name: string): Record<string, unknown> | undefined => {
	const args = Option.getOrUndefined(Arr.findFirst(s.queryInfo, (query) => query.name === name))?.args
	return typeof args === "object" && args !== null ? { ...args } : undefined
}

describe("kubernetes node", () => {
	it("reads the summary, the node's pods (200) and the CPU series in the window", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* shown()
					assert.deepInclude(argsOf(s, "summary"), { nodeName: NODE_NAME, ...WINDOW })
					assert.deepInclude(argsOf(s, "pods"), { nodeNames: [NODE_NAME], limit: 200 })
					assert.deepInclude(argsOf(s, "series"), { nodeName: NODE_NAME, metric: "cpu_usage" })
				}),
			),
		).resolves.toBeUndefined())

	it("a metric tab reads that metric's series; the same tab again reads nothing", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* shown()
					s.send(Msg.ClickedMetric({ metric: "memory_usage" }))
					assert.strictEqual(argsOf(s, "series")?.["metric"], "memory_usage")
					s.loaded("series", { ...SERIES, unit: "bytes" })
					s.send(Msg.ClickedMetric({ metric: "memory_usage" }))
					assert.strictEqual(s.model.metric, "memory_usage")
				}),
			),
		).resolves.toBeUndefined())

	it("pods on the node show a skeleton while loading and the failure when the read fails", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn()
					s.expect(Locator.attr("aria-label", "Loading pods")).toHaveCount(1)
					s.loadFailed("pods", PODS_FAILURE)
					s.expect(Locator.text("Couldn't load pods on this node")).toHaveCount(1)
					s.expect(Locator.text(failureSentence(PODS_FAILURE))).toHaveCount(1)
				}),
			),
		).resolves.toBeUndefined())

	it("a pod row links to the pod in its namespace, carrying the window", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn()
					s.loaded("pods", PODS_PAGE)
					s.expect(HtmlLocator.role("link", { name: /redis-0/ })).toHaveAttribute(
						"href",
						"/infra/kubernetes/pods/redis-0?namespace=data",
					)
				}),
			),
		).resolves.toBeUndefined())

	it("Reload re-reads every infra read and stops its spinner", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* shown()
					s.send(Msg.ClickedReload())
					assert.isTrue(s.model.isReloading)
					s.expectHas(RefreshInfra).resolve(RefreshInfra, Component.noop)
					s.resolve(CompleteNodeReloadSpin, Msg.CompletedReloadSpin({ version: 1 }))
					assert.isFalse(s.model.isReloading)
					s.keepPending("window")
				}),
			),
		).resolves.toBeUndefined())
})
