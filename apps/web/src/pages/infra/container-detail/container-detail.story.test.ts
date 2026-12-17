// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// What `/infra/containers/$containerName` draws and asks for.
import { Component } from "effect/ui"
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator, Story } from "effect/ui/testing"
import { LinkedCursorMessage, MountLinkedZoom } from "@maple/views/kit/charts/LinkedCursor"
import { Array as Arr, Effect, Option, type Scope } from "effect"
import { assert, describe, expect, it } from "vitest"
import { Navigate } from "../../../app-requests"
import { RefreshInfra, RetryContainerSummary } from "../../../queries/infra"
import {
	CompleteContainerReloadSpin,
	ContainerDetailMessage as Msg,
	ContainerDetailPageNoDeps,
} from "./ContainerDetailPage"
import { type ContainerDetailSearch, NOW, SERIES, SUMMARY, WINDOW } from "./fixture-data"
import { containerDetailFixtureProps } from "./fixtures"

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const WINDOW_ANSWER = { window: WINDOW, nowMs: NOW, locale: "en-US" }
const METRICS = ["cpu", "memory_percent", "memory_bytes", "network", "disk_io"] as const

const shown = (search: ContainerDetailSearch = {}) =>
	Effect.gen(function* () {
		const s = yield* Story.make(
			ContainerDetailPageNoDeps,
			containerDetailFixtureProps("org_acme", search),
		)
		s.loaded("chartRuntime", {})
		s.loaded("themeColors", {})
		s.loaded("window", WINDOW_ANSWER)
		s.loaded("summary", SUMMARY)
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

describe("container detail", () => {
	it("reads the summary and every stacked metric strip for the container on its host", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* shown({ host: "api-prod-1" })
					assert.deepInclude(argsOf(s, "summary"), {
						containerName: SUMMARY.containerName,
						hostName: "api-prod-1",
					})
					Arr.forEach(METRICS, (metric) =>
						assert.deepInclude(argsOf(s, metric), { metric, hostName: "api-prod-1" }),
					)
				}),
			),
		).resolves.toBeUndefined())

	it("a drag across the strips zooms the URL keeping the host", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* shown({ host: "api-prod-1", timePreset: "6h" })
					s.send(
						Msg.GotLinkedCursor({
							message: LinkedCursorMessage.SelectedChartRange({
								startMs: Date.UTC(2026, 9, 1, 10),
								endMs: Date.UTC(2026, 9, 1, 11),
							}),
						}),
					).expectExact(Navigate)
					const url = navigatedTo(s)
					assert.include(url, `/infra/containers/${SUMMARY.containerName}?`)
					assert.include(url, "host=api-prod-1")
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
						.expectHas(RetryContainerSummary)
						.resolve(RetryContainerSummary, Component.noop)
					s.send(Msg.ClickedReload())
					s.expectHas(RefreshInfra).resolve(RefreshInfra, Component.noop)
					s.resolve(CompleteContainerReloadSpin, Msg.CompletedReloadSpin({ version: 1 }))
					assert.isFalse(s.model.isReloading)
					s.keepPending("window")
				}),
			),
		).resolves.toBeUndefined())

	it("a quiet container offers a wider range, which keeps the host in the URL", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(
						ContainerDetailPageNoDeps,
						containerDetailFixtureProps("org_acme", { host: "api-prod-1" }),
					)
					s.loaded("chartRuntime", {})
					s.loaded("themeColors", {})
					s.loaded("window", WINDOW_ANSWER)
					s.loaded("summary", null)
					Arr.forEach(METRICS, (metric) => s.loaded(metric, { rows: [], unit: "percent" }))
					s.expectMount(MountLinkedZoom({ timeZone: "UTC" }))
					s.expect(Locator.text("This container sent no metrics", { exact: false })).toHaveCount(1)
					s.expect(HtmlLocator.role("link", { name: "Back to containers" })).toHaveAttribute(
						"href",
						"/infra/containers",
					)
					s.expect(HtmlLocator.role("link", { name: "Container logs" })).toHaveCount(1)
					s.expect(HtmlLocator.role("link", { name: "Container traces" })).toHaveCount(1)
					s.expect(HtmlLocator.role("link", { name: /Check host logs/ })).toHaveAttribute(
						"href",
						`/logs?whereClause=resource.host.name+%3D+%22api-prod-1%22&timePreset=1h`,
					)
					s.click(HtmlLocator.role("button", { name: "Show last 7 days" })).expectExact(Navigate)
					const args = Option.getOrUndefined(
						Arr.findFirst(s.pending, (pending) => pending.command.name === Navigate.key),
					)?.command.args
					s.resolve(Navigate, Component.noop)
					assert.deepInclude(args, {
						url: `/infra/containers/${SUMMARY.containerName}?host=api-prod-1&timePreset=7d`,
					})
				}),
			),
		).resolves.toBeUndefined())

	it("filters troubleshooting Docker logs by container.id when the container summary provides one", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(
						ContainerDetailPageNoDeps,
						containerDetailFixtureProps("org_acme", { host: "api-prod-1" }),
					)
					s.loaded("chartRuntime", {})
					s.loaded("themeColors", {})
					s.loaded("window", WINDOW_ANSWER)
					s.loaded("summary", SUMMARY)
					Arr.forEach(METRICS, (metric) => s.loaded(metric, { rows: [], unit: "percent" }))
					s.expectMount(MountLinkedZoom({ timeZone: "UTC" }))
					s.expect(HtmlLocator.role("link", { name: /Check container logs/ })).toHaveAttribute(
						"href",
						`/logs?whereClause=resource.container.id+%3D+%22${SUMMARY.containerId}%22&timePreset=1h`,
					)
				}),
			),
		).resolves.toBeUndefined())
})
