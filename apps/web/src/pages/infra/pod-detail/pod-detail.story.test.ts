// What `/infra/kubernetes/pods/$podName` draws and asks for.
import { Component } from "effect/ui"
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator, Story } from "effect/ui/testing"
import { LinkedCursorMessage, MountLinkedZoom } from "@maple/views/kit/charts/LinkedCursor"
import { Array as Arr, Effect, Option, type Scope } from "effect"
import { assert, expect, it } from "vitest"
import { Navigate } from "../../../app-requests"
import { RefreshInfra } from "../../../queries/infra"
import { RetryPodSummary } from "../../../queries/kubernetes"
import { CompletePodReloadSpin, PodDetailMessage as Msg, PodDetailPageNoDeps } from "./PodDetailPage"
import { NOW, POD_NAME, POD_RESTARTS, type PodDetailSearch, SERIES, SUMMARY, WINDOW } from "./fixture-data"
import { podDetailFixtureProps } from "./fixtures"
import { podWorkloadOf } from "./view"

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const WINDOW_ANSWER = { window: WINDOW, nowMs: NOW, locale: "en-US" }
const METRICS = ["cpu_limit", "memory_limit", "cpu_usage", "cpu_request", "memory_request"] as const

const shown = (search: PodDetailSearch = { namespace: "default" }) =>
	Effect.gen(function* () {
		const s = yield* Story.make(PodDetailPageNoDeps, podDetailFixtureProps("org_acme", search))
		s.loaded("chartRuntime", {})
		s.loaded("themeColors", {})
		s.loaded("window", WINDOW_ANSWER)
		s.loaded("summary", SUMMARY)
		s.loaded("restarts", POD_RESTARTS)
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

it("kubernetes pod", async () => {
	// the window reads the summary, every stacked pod metric and the pod's restarts in its namespace
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* shown()
				assert.deepInclude(argsOf(s, "summary"), { podName: POD_NAME, namespace: "default" })
				assert.deepInclude(argsOf(s, "restarts"), { podNames: [POD_NAME], namespace: "default" })
				Arr.forEach(METRICS, (metric) =>
					assert.deepInclude(argsOf(s, metric), { metric, namespace: "default" }),
				)
			}),
		),
	).resolves.toBeUndefined()

	// after a Reload a namespace change reads under the kept window
	await expect(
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
				s.keepPending("summary").keepPending("restarts")
				Arr.forEach(METRICS, (metric) => s.keepPending(metric))
			}),
		),
	).resolves.toBeUndefined()

	// a drag across the strips zooms the URL and Try again refetches the summary alone
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* shown({ namespace: "default", timePreset: "6h" })
				s.send(
					Msg.GotLinkedCursor({
						message: LinkedCursorMessage.SelectedChartRange({
							startMs: Date.UTC(2026, 9, 1, 10),
							endMs: Date.UTC(2026, 9, 1, 11),
						}),
					}),
				).expectExact(Navigate)
				const url = navigatedTo(s)
				assert.include(url, `/infra/kubernetes/pods/${POD_NAME}?`)
				assert.include(url, "namespace=default")
				assert.include(url, "startTime=")
				assert.notInclude(url, "timePreset=6h")
				s.send(Msg.ClickedRetrySummary())
					.expectExact(RetryPodSummary)
					.resolve(RetryPodSummary, Component.noop)
			}),
		),
	).resolves.toBeUndefined()

	// renders restarts, linked zoom mount, and cross-signal explore links
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* HtmlScene.make(
					PodDetailPageNoDeps,
					podDetailFixtureProps("org_acme", { namespace: "default" }),
				)
				s.loaded("window", WINDOW_ANSWER)
				s.loaded("summary", SUMMARY)
				s.loaded("restarts", POD_RESTARTS)
				s.keepPending("chartRuntime").keepPending("themeColors")
				Arr.forEach(METRICS, (metric) => s.keepPending(metric))
				s.expectMount(MountLinkedZoom({ timeZone: "UTC" }))
				s.expect(Locator.text("Container restarts")).toHaveCount(1)
				s.expect(Locator.text("OOMKilled", { exact: true })).toHaveCount(1)
				s.expect(HtmlLocator.role("link", { name: "Pod logs" })).toHaveCount(1)
				s.expect(HtmlLocator.role("link", { name: "Pod traces" })).toHaveCount(1)
				s.expect(HtmlLocator.role("link", { name: `node ${SUMMARY.nodeName}` })).toHaveAttribute(
					"href",
					`/infra/kubernetes/nodes/${SUMMARY.nodeName}?cluster=prod&timePreset=1h`,
				)
			}),
		),
	).resolves.toBeUndefined()

	// omits the hero namespace chip and namespace filter when the URL carries no namespace
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* HtmlScene.make(PodDetailPageNoDeps, podDetailFixtureProps("org_acme", {}))
				s.loaded("window", WINDOW_ANSWER)
				s.loaded("summary", SUMMARY)
				s.loaded("restarts", POD_RESTARTS)
				s.keepPending("chartRuntime").keepPending("themeColors")
				Arr.forEach(METRICS, (metric) => s.keepPending(metric))
				s.expectMount(MountLinkedZoom({ timeZone: "UTC" }))
				s.expect(HtmlLocator.role("link", { name: /^ns / })).toHaveCount(0)
				const expectedParams = new URLSearchParams({
					whereClause: `resource.k8s.pod.name = "${POD_NAME}"`,
					resourceAttributeFilters: `[{"key":"k8s.pod.name","value":"${POD_NAME}"}]`,
					timePreset: "1h",
				})
				s.expect(HtmlLocator.role("link", { name: "Pod logs" })).toHaveAttribute(
					"href",
					`/logs?${expectedParams.toString()}`,
				)
			}),
		),
	).resolves.toBeUndefined()
})

it("a Job's pod names the Job as its workload", () => {
	expect(podWorkloadOf({ ...SUMMARY, deploymentName: "", jobName: "nightly-backup" })).toMatchObject({
		kind: "job",
		name: "nightly-backup",
	})
	expect(podWorkloadOf({ ...SUMMARY, deploymentName: "", jobName: "" })).toBeNull()
})
