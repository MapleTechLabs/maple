// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// What `/infra/kubernetes/workloads/$kind/$workloadName` draws and asks for.
import { Component } from "effect/ui"
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Story } from "effect/ui/testing"
import { LinkedCursorMessage, MountLinkedZoom } from "@maple/views/kit/charts/LinkedCursor"
import { Array as Arr, Effect, Option, type Scope } from "effect"
import { assert, describe, expect, it } from "vitest"
import { Navigate } from "../../../app-requests"
import { RefreshInfra } from "../../../queries/infra"
import { RetryInfraPods, RetryWorkloadSummary } from "../../../queries/kubernetes"
import { PODS_PAGE } from "../kit/k8s-fixture-data"
import { NOW, SERIES, SUMMARY, WINDOW, WORKLOAD_NAME, type WorkloadDetailAnswers } from "./fixture-data"
import { workloadDetailFixtureProps } from "./fixtures"
import {
	CompleteWorkloadReloadSpin,
	WorkloadDetailMessage as Msg,
	WorkloadDetailPageNoDeps,
} from "./WorkloadDetailPage"

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const METRICS = ["cpu_limit", "memory_limit", "cpu_usage"] as const

const shown = (answers: WorkloadDetailAnswers = { search: { namespace: "shop" } }) =>
	Effect.gen(function* () {
		const s = yield* Story.make(WorkloadDetailPageNoDeps, workloadDetailFixtureProps("org_acme", answers))
		s.loaded("chartRuntime", {})
		s.loaded("themeColors", {})
		s.loaded("window", { window: WINDOW, nowMs: NOW, locale: "en-US" })
		s.loaded("summary", SUMMARY)
		s.loaded("pods", PODS_PAGE)
		Arr.forEach(METRICS, (metric) => s.loaded(metric, SERIES))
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

describe("kubernetes workload", () => {
	it("reads the summary, the workload's pods in its namespace and every per-pod stacked series", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* shown()
					assert.deepInclude(argsOf(s, "summary"), {
						kind: "deployment",
						workloadName: WORKLOAD_NAME,
					})
					assert.deepInclude(argsOf(s, "pods"), {
						workloadKind: "deployment",
						workloadName: WORKLOAD_NAME,
						namespaces: ["shop"],
						limit: 200,
					})
					Arr.forEach(METRICS, (metric) =>
						assert.deepInclude(argsOf(s, metric), { metric, groupByPod: true }),
					)
				}),
			),
		).resolves.toBeUndefined())

	it("asks for aggregate series across all strips once the breakdown is unticked", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* shown()
					s.send(Msg.ToggledGroupByPod({ isChecked: false }))
					Arr.forEach(METRICS, (metric) => {
						assert.deepInclude(argsOf(s, metric), { metric, groupByPod: false })
						s.keepPending(metric)
					})
				}),
			),
		).resolves.toBeUndefined())

	it("a drag across the strips zooms the URL keeping the namespace", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* shown({ search: { namespace: "shop", timePreset: "6h" } })
					s.send(
						Msg.GotLinkedCursor({
							message: LinkedCursorMessage.SelectedChartRange({
								startMs: Date.UTC(2026, 9, 1, 10),
								endMs: Date.UTC(2026, 9, 1, 11),
							}),
						}),
					).expectExact(Navigate)
					const url = navigatedTo(s)
					assert.include(url, `/infra/kubernetes/workloads/deployment/${WORKLOAD_NAME}?`)
					assert.include(url, "namespace=shop")
					assert.include(url, "startTime=")
					assert.notInclude(url, "timePreset=6h")
				}),
			),
		).resolves.toBeUndefined())

	it("mounts linked zoom and renders cross-signal explore links", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(
						WorkloadDetailPageNoDeps,
						workloadDetailFixtureProps("org_acme", { search: { namespace: "shop" } }),
					)
					s.loaded("window", { window: WINDOW, nowMs: NOW, locale: "en-US" })
					s.loaded("summary", SUMMARY)
					s.loaded("pods", PODS_PAGE)
					s.keepPending("chartRuntime").keepPending("themeColors")
					Arr.forEach(METRICS, (metric) => s.keepPending(metric))
					s.expectMount(MountLinkedZoom({ timeZone: "UTC" }))
					s.expect(HtmlLocator.role("link", { name: "Workload logs" })).toHaveCount(1)
					s.expect(HtmlLocator.role("link", { name: "Workload traces" })).toHaveCount(1)
				}),
			),
		).resolves.toBeUndefined())

	it("each failure card's Try again refetches its own read; Reload re-reads every infra read", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* shown()
					s.send(Msg.ClickedRetrySummary())
						.expectExact(RetryWorkloadSummary)
						.resolve(RetryWorkloadSummary, Component.noop)
					s.send(Msg.ClickedRetryPods())
						.expectExact(RetryInfraPods)
						.resolve(RetryInfraPods, Component.noop)
					s.send(Msg.ClickedReload())
					s.expectHas(RefreshInfra).resolve(RefreshInfra, Component.noop)
					s.resolve(CompleteWorkloadReloadSpin, Msg.CompletedReloadSpin({ version: 1 }))
					assert.isFalse(s.model.isReloading)
					s.keepPending("window")
				}),
			),
		).resolves.toBeUndefined())
})
