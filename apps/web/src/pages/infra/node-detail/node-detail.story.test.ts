// What `/infra/kubernetes/nodes/$nodeName` draws and asks for.
import { Component } from "effect/ui"
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator, Story } from "effect/ui/testing"
import { LinkedCursorMessage, MountLinkedZoom } from "@maple/views/kit/charts/LinkedCursor"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { failureSentence } from "@maple/views/kit/error-state.helpers"
import { Array as Arr, Effect, Option, type Scope } from "effect"
import { assert, describe, expect, it } from "vitest"
import { Navigate } from "../../../app-requests"
import { RefreshInfra } from "../../../queries/infra"
import { RetryInfraPods } from "../../../queries/kubernetes"
import { PODS_PAGE } from "../kit/k8s-fixture-data"
import { CompleteNodeReloadSpin, NodeDetailMessage as Msg, NodeDetailPageNoDeps } from "./NodeDetailPage"
import { NODE_NAME, type NodeDetailSearch, NOW, SERIES, SUMMARY, WINDOW } from "./fixture-data"
import { nodeDetailFixtureProps } from "./fixtures"

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const WINDOW_ANSWER = { window: WINDOW, nowMs: NOW, locale: "en-US" }
const PODS_FAILURE = { ...toLoadFailure(new Error("boom")), message: "The pods read timed out." }
const METRICS = ["cpu_utilization", "memory_utilization", "cpu_usage", "memory_usage", "uptime"] as const

const shown = (search: NodeDetailSearch = {}) =>
	Effect.gen(function* () {
		const s = yield* Story.make(NodeDetailPageNoDeps, nodeDetailFixtureProps("org_acme", search))
		s.loaded("chartRuntime", {})
		s.loaded("themeColors", {})
		s.loaded("window", WINDOW_ANSWER)
		s.loaded("summary", SUMMARY)
		s.loaded("pods", PODS_PAGE)
		Arr.forEach(METRICS, (metric) => s.loaded(metric, SERIES))
		return s
	})

/** Drawn with the window and summary answered; charts stay loading, the pods read is the test's. */
const drawn = (search: NodeDetailSearch = {}) =>
	Effect.gen(function* () {
		const s = yield* HtmlScene.make(NodeDetailPageNoDeps, nodeDetailFixtureProps("org_acme", search))
		s.loaded("window", WINDOW_ANSWER)
		s.loaded("summary", SUMMARY)
		s.keepPending("chartRuntime").keepPending("themeColors")
		Arr.forEach(METRICS, (metric) => s.keepPending(metric))
		s.expectMount(MountLinkedZoom({ timeZone: "UTC" }))
		return s
	})

type Steps = Effect.Success<ReturnType<typeof shown>>

const argsOf = (s: Steps, name: string): Record<string, unknown> | undefined => {
	const args = Option.getOrUndefined(Arr.findFirst(s.queryInfo, (query) => query.name === name))?.args
	return typeof args === "object" && args !== null ? { ...args } : undefined
}

const navigatedTo = (s: Steps): string => {
	const args = Option.getOrUndefined(
		Arr.findFirst(s.pending, (pending) => pending.command.name === Navigate.key),
	)?.command.args
	s.resolve(Navigate, Component.noop)
	return typeof args === "object" && args !== null && "url" in args ? String(args.url) : ""
}

describe("kubernetes node", () => {
	it("scopes pods and metric strips to the summary cluster when ?cluster= is omitted", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* shown()
					assert.deepInclude(argsOf(s, "summary"), { nodeName: NODE_NAME, ...WINDOW })
					assert.deepInclude(argsOf(s, "pods"), {
						nodeNames: [NODE_NAME],
						clusters: [SUMMARY.clusterName],
						limit: 200,
					})
					Arr.forEach(METRICS, (metric) =>
						assert.deepInclude(argsOf(s, metric), {
							nodeName: NODE_NAME,
							clusterName: SUMMARY.clusterName,
							metric,
						}),
					)
				}),
			),
		).resolves.toBeUndefined()

		// scopes summary, pods, charts and zoom URL to the cluster search param when present
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* shown({ cluster: "prod" })
					assert.deepInclude(argsOf(s, "summary"), {
						nodeName: NODE_NAME,
						clusterName: "prod",
						...WINDOW,
					})
					assert.deepInclude(argsOf(s, "pods"), {
						nodeNames: [NODE_NAME],
						clusters: ["prod"],
						limit: 200,
					})
					Arr.forEach(METRICS, (metric) =>
						assert.deepInclude(argsOf(s, metric), {
							nodeName: NODE_NAME,
							clusterName: "prod",
							metric,
						}),
					)
					s.send(
						Msg.GotLinkedCursor({
							message: LinkedCursorMessage.SelectedChartRange({
								startMs: Date.UTC(2026, 9, 1, 10),
								endMs: Date.UTC(2026, 9, 1, 11),
							}),
						}),
					).expectExact(Navigate)
					const url = navigatedTo(s)
					assert.include(url, "cluster=prod")
					assert.include(url, "startTime=")
				}),
			),
		).resolves.toBeUndefined()

		// a drag across the strips zooms the URL
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* shown()
					s.send(
						Msg.GotLinkedCursor({
							message: LinkedCursorMessage.SelectedChartRange({
								startMs: Date.UTC(2026, 9, 1, 10),
								endMs: Date.UTC(2026, 9, 1, 11),
							}),
						}),
					).expectExact(Navigate)
					const url = navigatedTo(s)
					assert.include(url, `/infra/kubernetes/nodes/${NODE_NAME}?`)
					assert.include(url, "startTime=")
				}),
			),
		).resolves.toBeUndefined()

		// shows a stat skeleton while summary is loading instead of flashing no-metrics
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(
						NodeDetailPageNoDeps,
						nodeDetailFixtureProps("org_acme", {}),
					)
					s.loaded("window", WINDOW_ANSWER)
					s.keepPending("summary").keepPending("chartRuntime").keepPending("themeColors")
					s.expectMount(MountLinkedZoom({ timeZone: "UTC" }))
					s.expect(Locator.text("No metrics arrived for this node", { exact: false })).toHaveCount(
						0,
					)
				}),
			),
		).resolves.toBeUndefined()

		// pods on the node show a skeleton while loading and the failure when the read fails
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn()
					s.expect(Locator.attr("aria-label", "Loading pods")).toHaveCount(1)
					s.loadFailed("pods", PODS_FAILURE)
					s.expect(Locator.text("Couldn't load pods on this node")).toHaveCount(1)
					s.expect(Locator.text(failureSentence(PODS_FAILURE))).toHaveCount(1)
					s.click(HtmlLocator.role("button", { name: "Try again" })).expectExact(RetryInfraPods)
					s.resolve(RetryInfraPods, Component.noop)
				}),
			),
		).resolves.toBeUndefined()

		// a node with more pods than the read returns says how many the table leaves out
		await expect(
			run(
				Effect.gen(function* () {
					const shownPods = PODS_PAGE.data.length
					const s = yield* drawn()
					s.loaded("pods", { data: PODS_PAGE.data, totalCount: 340 })
					s.expect(Locator.text(`Top ${shownPods} of 340`)).toHaveCount(1)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a pod row links to the pod in its namespace and the rail exposes host/log/trace pivots", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn()
					s.loaded("pods", PODS_PAGE)
					s.expect(HtmlLocator.role("link", { name: /redis-0/ })).toHaveAttribute(
						"href",
						"/infra/kubernetes/pods/redis-0?namespace=data&timePreset=1h",
					)
					s.expect(HtmlLocator.role("link", { name: /Host metrics/ })).toHaveAttribute(
						"href",
						`/infra/hosts/${NODE_NAME}?timePreset=1h`,
					)
					s.expect(HtmlLocator.role("link", { name: "Node logs" })).toHaveCount(1)
					s.expect(HtmlLocator.role("link", { name: "Node traces" })).toHaveCount(1)
					s.expect(HtmlLocator.role("link", { name: /Cluster nodes/ })).toHaveCount(1)
				}),
			),
		).resolves.toBeUndefined()

		// Reload re-reads every infra read and stops its spinner
		await expect(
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
		).resolves.toBeUndefined()
	})
})
