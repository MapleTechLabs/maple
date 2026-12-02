// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// What `/infra/kubernetes/workloads/$kind/$workloadName` draws and asks for, ported from the Foldkit
// workloads scene test (the aggregate series) and the page's own update branches.
import { Component } from "@effect/ui"
import { Story } from "@effect/ui/testing"
import { Array as Arr, Effect, Option, type Scope } from "effect"
import { assert, describe, expect, it } from "vitest"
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

const shown = (answers: WorkloadDetailAnswers = { search: { namespace: "shop" } }) =>
	Effect.gen(function* () {
		const s = yield* Story.make(WorkloadDetailPageNoDeps, workloadDetailFixtureProps("org_acme", answers))
		s.loaded("chartRuntime", {})
		s.loaded("themeColors", {})
		s.loaded("window", { window: WINDOW, nowMs: NOW, locale: "en-US" })
		s.loaded("summary", SUMMARY)
		s.loaded("pods", PODS_PAGE)
		s.loaded("series", SERIES)
		return s
	})

type Steps = Effect.Success<ReturnType<typeof shown>>

const argsOf = (s: Steps, name: string): Record<string, unknown> | undefined => {
	const args = Option.getOrUndefined(Arr.findFirst(s.queryInfo, (query) => query.name === name))?.args
	return typeof args === "object" && args !== null ? { ...args } : undefined
}

describe("kubernetes workload", () => {
	it("reads the summary, the workload's pods in its namespace and the per-pod CPU limit series", () =>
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
					assert.deepInclude(argsOf(s, "series"), { metric: "cpu_limit", groupByPod: true })
				}),
			),
		).resolves.toBeUndefined())

	it("asks for the aggregate series once the breakdown is unticked", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* shown()
					s.send(Msg.ToggledGroupByPod({ isChecked: false }))
					assert.deepInclude(argsOf(s, "series"), { metric: "cpu_limit", groupByPod: false })
					s.loaded("series", SERIES)
					s.send(Msg.ClickedMetric({ metric: "memory_limit" }))
					assert.deepInclude(argsOf(s, "series"), { metric: "memory_limit", groupByPod: false })
					s.keepPending("series")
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
