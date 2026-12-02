// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// What `/infra/containers/$containerName` draws and asks for, ported from the Foldkit scene test.
import { Component } from "@effect/ui"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator, Story } from "@effect/ui/testing"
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
		s.loaded("series", SERIES)
		return s
	})

type Steps = Effect.Success<ReturnType<typeof shown>>

const argsOf = (s: Steps, name: string): Record<string, unknown> | undefined => {
	const args = Option.getOrUndefined(Arr.findFirst(s.queryInfo, (query) => query.name === name))?.args
	return typeof args === "object" && args !== null ? { ...args } : undefined
}

describe("container detail", () => {
	it("reads the summary and the CPU series for the container on the host the list linked with", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* shown({ host: "api-prod-1" })
					assert.deepInclude(argsOf(s, "summary"), {
						containerName: SUMMARY.containerName,
						hostName: "api-prod-1",
					})
					assert.deepInclude(argsOf(s, "series"), { metric: "cpu", hostName: "api-prod-1" })
				}),
			),
		).resolves.toBeUndefined())

	it("a metric tab reads that metric's series; the same tab again reads nothing", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* shown()
					s.send(Msg.ClickedMetric({ metric: "memory_bytes" }))
					assert.strictEqual(argsOf(s, "series")?.["metric"], "memory_bytes")
					s.loaded("series", { ...SERIES, unit: "bytes" })
					s.send(Msg.ClickedMetric({ metric: "memory_bytes" }))
					assert.strictEqual(s.model.metric, "memory_bytes")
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
					s.loaded("series", { rows: [], unit: "percent" })
					s.expect(Locator.text("This container sent no metrics", { exact: false })).toHaveCount(1)
					s.expect(HtmlLocator.role("link", { name: "Back to containers" })).toHaveAttribute(
						"href",
						"/infra/containers",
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
})
