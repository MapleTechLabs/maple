// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// What `/infra/hosts/$hostName` draws and asks for, ported from the Foldkit page's scene test.
import { Component } from "effect/ui"
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator, Story } from "effect/ui/testing"
import * as Chart from "@maple/views/charts/chart"
import { LinkedCursorMessage, MountLinkedZoom } from "@maple/views/kit/charts/LinkedCursor"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Effect, Option, type Scope } from "effect"
import { assert, describe, expect, it } from "vitest"
import { Navigate } from "../../../app-requests"
import { RefreshInfra, RetryHostSummary } from "../../../queries/infra"
import { HOST_NAME, type HostDetailSearch, NOW, SERIES, SUMMARY, WINDOW } from "./fixture-data"
import { hostDetailFixtureProps } from "./fixtures"
import { CompleteHostReloadSpin, HostDetailMessage as Msg, HostDetailPageNoDeps } from "./HostDetailPage"

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const WINDOW_ANSWER = { window: WINDOW, nowMs: NOW, locale: "en-US" }
const METRICS = ["cpu", "memory", "filesystem", "network", "load15"] as const

const shown = (search: HostDetailSearch = {}) =>
	Effect.gen(function* () {
		const s = yield* Story.make(HostDetailPageNoDeps, hostDetailFixtureProps("org_acme", search))
		s.loaded("chartRuntime", {})
		s.loaded("themeColors", {})
		s.loaded("window", WINDOW_ANSWER)
		s.loaded("summary", SUMMARY)
		Arr.forEach(METRICS, (metric) => s.loaded(metric, SERIES[metric]))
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

describe("host detail", () => {
	it("the window reads the summary and every metric strip's series for the host", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* shown()
					assert.deepInclude(argsOf(s, "summary"), { hostName: HOST_NAME, ...WINDOW })
					Arr.forEach(METRICS, (metric) =>
						assert.deepInclude(argsOf(s, metric), { hostName: HOST_NAME, metric }),
					)
				}),
			),
		).resolves.toBeUndefined())

	it("a drag across the strips zooms the URL to the dragged span", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* shown({ timePreset: "6h" })
					s.send(
						Msg.GotLinkedCursor({
							message: LinkedCursorMessage.SelectedChartRange({
								startMs: Date.UTC(2026, 9, 1, 10),
								endMs: Date.UTC(2026, 9, 1, 11),
							}),
						}),
					).expectExact(Navigate)
					const url = navigatedTo(s)
					assert.include(url, `/infra/hosts/${HOST_NAME}?`)
					assert.include(url, "startTime=")
					assert.notInclude(url, "timePreset=6h")
				}),
			),
		).resolves.toBeUndefined())

	it("Try again refetches the summary alone; Reload re-reads every infra read", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* shown()
					s.send(Msg.ClickedRetrySummary())
						.expectHas(RetryHostSummary)
						.resolve(RetryHostSummary, Component.noop)
					s.send(Msg.ClickedReload())
					s.expectHas(RefreshInfra).resolve(RefreshInfra, Component.noop)
					s.resolve(CompleteHostReloadSpin, Msg.CompletedReloadSpin({ version: 1 }))
					assert.isFalse(s.model.isReloading)
					s.keepPending("window")
				}),
			),
		).resolves.toBeUndefined())

	it("a quiet host offers a wider range and the way back to the list", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(
						HostDetailPageNoDeps,
						hostDetailFixtureProps("org_acme", {}),
					)
					s.loaded("window", WINDOW_ANSWER)
					s.loaded("summary", null)
					s.keepPending("chartRuntime").keepPending("themeColors")
					Arr.forEach(METRICS, (metric) => s.keepPending(metric))
					s.expectMount(MountLinkedZoom({ timeZone: "UTC" }))
					s.expect(Locator.text("This host sent no metrics", { exact: false })).toHaveCount(1)
					s.expect(HtmlLocator.role("link", { name: "Back to hosts" })).toHaveAttribute(
						"href",
						"/infra/hosts",
					)
					s.click(HtmlLocator.role("button", { name: "Show last 7 days" })).expectExact(Navigate)
					s.resolve(Navigate, Component.noop)
				}),
			),
		).resolves.toBeUndefined())

	it("a failed summary keeps the host's name as the title beside the failure", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(
						HostDetailPageNoDeps,
						hostDetailFixtureProps("org_acme", {}),
					)
					s.loaded("window", WINDOW_ANSWER)
					s.loadFailed("summary", toLoadFailure(new Error("Boom")))
					s.expect(Locator.text("Couldn't load host summary")).toHaveCount(1)
					s.expect(HtmlLocator.role("heading", { name: HOST_NAME })).toHaveCount(1)
					s.expectMount(MountLinkedZoom({ timeZone: "UTC" }))
					s.keepPending("chartRuntime").keepPending("themeColors")
					Arr.forEach(METRICS, (metric) => s.keepPending(metric))
				}),
			),
		).resolves.toBeUndefined())

	it("shows troubleshooting checks, verification links, and collector setup trigger when all series are empty", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(
						HostDetailPageNoDeps,
						hostDetailFixtureProps("org_acme", {}),
					)
					s.keepPending("chartRuntime").keepPending("themeColors")
					s.loaded("window", WINDOW_ANSWER)
					s.loaded("summary", null)
					Arr.forEach(METRICS, (metric) => s.loaded(metric, { rows: [], unit: "percent" }))
					s.expectMount(MountLinkedZoom({ timeZone: "UTC" }))
					s.expect(Locator.text("Troubleshoot missing host metrics")).toHaveCount(1)
					s.expect(HtmlLocator.role("link", { name: /Inspect raw metrics/ })).toHaveAttribute(
						"href",
						"/metrics?q=system.&timePreset=1h",
					)
					s.expect(HtmlLocator.role("link", { name: /Setup health/ })).toHaveAttribute(
						"href",
						"/settings/setup-health",
					)
					s.expect(HtmlLocator.role("button", { name: "Set up collector" })).toHaveCount(1)
					const story = yield* shown()
					assert.isFalse(story.model.isInstallOpen)
					story.send(Msg.ClickedOpenInstall())
					assert.isTrue(story.model.isInstallOpen)
					story.send(Msg.ClosedInstall())
					assert.isFalse(story.model.isInstallOpen)
				}),
			),
		).resolves.toBeUndefined())

	it("renders per-strip Metrics Explorer links and synced hover readout payloads when loaded", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(
						HostDetailPageNoDeps,
						hostDetailFixtureProps("org_acme", {}),
					)
					s.keepPending("chartRuntime").keepPending("themeColors")
					s.loaded("window", WINDOW_ANSWER)
					s.loaded("summary", SUMMARY)
					Arr.forEach(METRICS, (metric) => s.loaded(metric, SERIES[metric]))
					s.expectMount(MountLinkedZoom({ timeZone: "UTC" }))
					s.expect(
						HtmlLocator.role("link", { name: "Open system.cpu.utilization in Metrics Explorer" }),
					).toHaveAttribute(
						"href",
						`/metrics/system.cpu.utilization?where=resource.host.name+%3D+%22${HOST_NAME}%22+AND+attr.state+%21%3D+%22idle%22&groupBy=attr.state&timePreset=1h`,
					)
					s.expect(Locator.attr("data-linked-cursor-time", "")).toHaveCount(1)
					s.expect(Locator.attr("data-linked-readout-value", "")).toHaveCount(5)
					// Toggling one series off in a multi-series strip updates that strip's hiddenKeys in state.
					const story = yield* shown()
					story.send(
						Msg.GotChartMessage({
							metric: "network",
							message: Chart.Message.ToggledLegendSeries({
								key: "transmit",
								keys: ["receive", "transmit"],
							}),
						}),
					)
					expect(story.model.charts.network?.hiddenKeys).toEqual(["transmit"])
				}),
			),
		).resolves.toBeUndefined())
})
