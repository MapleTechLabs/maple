// What `/infra/hosts/$hostName` draws and asks for, ported from the Foldkit page's scene test.
import { Component } from "effect/ui"
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator, Story } from "effect/ui/testing"
import * as Chart from "@maple/views/charts/chart"
import { MountLinkedZoom } from "@maple/views/kit/charts/LinkedCursor"

import { Array as Arr, Effect, type Scope } from "effect"
import { assert, describe, expect, it } from "vitest"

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

describe("host detail", () => {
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
