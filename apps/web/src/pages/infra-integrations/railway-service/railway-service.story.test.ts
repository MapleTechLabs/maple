// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// What `/infra/railway/$serviceId` draws and asks for, ported from the Foldkit page's scene tests.
import { Component } from "effect/ui"
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator, Story } from "effect/ui/testing"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { LinkedCursorMessage } from "@maple/views/kit/charts/LinkedCursor"
import { Array as Arr, Effect, Option, type Scope } from "effect"
import { assert, describe, expect, it } from "vitest"
import { Navigate } from "../../../app-requests"
import { RefreshRailway } from "../../../queries/railway"
import { NOW, SERIES, SERVICE, type ServiceSearch, traced } from "./fixture-data"
import { serviceFixtureProps } from "./fixtures"
import { RailwayServiceMessage, RailwayServicePageNoDeps } from "./RailwayServicePage"

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const WINDOW = { startTime: "2026-10-01 06:00:00", endTime: "2026-10-01 12:00:00" }
const SEARCH = { environmentId: "env_prod" }

const argsOf = (
	s: { readonly queryInfo: ReadonlyArray<{ readonly name: string; readonly args: unknown }> },
	name: string,
) =>
	Option.getOrUndefined(
		Option.map(
			Arr.findFirst(s.queryInfo, (info) => info.name === name),
			(info) => info.args,
		),
	)

/** The page drawn with the window and the service's row answered; the charts stay skeletons. */
const drawn = (search: ServiceSearch = SEARCH) =>
	Effect.gen(function* () {
		const s = yield* HtmlScene.make(RailwayServicePageNoDeps, serviceFixtureProps("org_acme", search))
		s.loaded("window", { window: WINDOW, nowMs: NOW, locale: "en-US" })
		s.keepPending("chartRuntime").keepPending("themeColors")
		s.loaded("services", [SERVICE])
		s.loaded("series", SERIES)
		return s
	})

describe("railway service", () => {
	it("reads the fleet rows, the service's series bucketed for ~100 points, and the traced services", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* Story.make(
						RailwayServicePageNoDeps,
						serviceFixtureProps("org_acme", SEARCH),
					)
					assert.isUndefined(argsOf(s, "series"))
					s.loaded("window", { window: WINDOW, nowMs: NOW, locale: "en-US" })
					assert.deepStrictEqual(argsOf(s, "services"), { orgId: "org_acme", ...WINDOW })
					assert.deepStrictEqual(argsOf(s, "series"), {
						orgId: "org_acme",
						...WINDOW,
						environmentId: "env_prod",
						serviceId: "svc_api",
						bucketSeconds: 300,
					})
					assert.deepStrictEqual(argsOf(s, "traced"), { orgId: "org_acme", ...WINDOW })
					s.keepPending("services")
						.keepPending("series")
						.keepPending("traced")
						.keepPending("chartRuntime")
						.keepPending("themeColors")
				}),
			),
		).resolves.toBeUndefined())

	it("an environment change reads under the kept window", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* Story.make(
						RailwayServicePageNoDeps,
						serviceFixtureProps("org_acme", { environmentId: "env_staging" }),
					)
					s.loaded("window", { window: WINDOW, nowMs: NOW, locale: "en-US" })
					assert.deepStrictEqual(argsOf(s, "window"), {
						startTime: undefined,
						endTime: undefined,
						preset: "6h",
						timeZone: "UTC",
						refreshVersion: 0,
					})
					assert.deepStrictEqual(argsOf(s, "series"), {
						orgId: "org_acme",
						...WINDOW,
						environmentId: "env_staging",
						serviceId: "svc_api",
						bucketSeconds: 300,
					})
					s.keepPending("services")
						.keepPending("series")
						.keepPending("traced")
						.keepPending("chartRuntime")
						.keepPending("themeColors")
				}),
			),
		).resolves.toBeUndefined())

	it("titles itself by the service id until its row loads, then by name with its stats", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(
						RailwayServicePageNoDeps,
						serviceFixtureProps("org_acme", SEARCH),
					)
					s.loaded("window", { window: WINDOW, nowMs: NOW, locale: "en-US" })
					s.expect(HtmlLocator.role("heading", { name: "svc_api" })).toHaveCount(1)
					s.loaded("services", [SERVICE])
					s.expect(HtmlLocator.role("heading", { name: "api" })).toHaveCount(1)
					s.expect(Locator.text("1.5 vCPU")).toHaveCount(1)
					s.keepPending("series")
						.keepPending("traced")
						.keepPending("chartRuntime")
						.keepPending("themeColors")
				}),
			),
		).resolves.toBeUndefined())

	it("links its traces when a traced service has its name, and says so when none does", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn()
					s.loaded("traced", traced("web", "api"))
					s.expect(HtmlLocator.role("link", { name: "traced as api" })).toHaveAttribute(
						"href",
						"/services/api",
					)
					const t = yield* drawn()
					t.loaded("traced", traced("web"))
					t.expect(Locator.text("no traces matched")).toHaveCount(1)
					t.expect(HtmlLocator.role("link", { name: /traced as/ })).toHaveCount(0)
				}),
			),
		).resolves.toBeUndefined())

	it("says a failed series read failed, and Try again invalidates the Railway reads", () =>
		expect(
			run(
				Effect.gen(function* () {
					const page = yield* HtmlScene.make(
						RailwayServicePageNoDeps,
						serviceFixtureProps("org_acme", SEARCH),
					)
					page.loaded("window", { window: WINDOW, nowMs: NOW, locale: "en-US" })
					page.loaded("services", [SERVICE])
					page.loaded("traced", traced())
					page.loaded("chartRuntime", {})
					page.loaded("themeColors", {})
					page.loadFailed("series", toLoadFailure(new Error("boom")))
					page.expect(Locator.text("Couldn't load service metrics")).toHaveCount(1)
					const s = yield* Story.make(
						RailwayServicePageNoDeps,
						serviceFixtureProps("org_acme", SEARCH),
					)
					s.loaded("window", { window: WINDOW, nowMs: NOW, locale: "en-US" })
					s.loadFailed("series", toLoadFailure(new Error("boom")))
					s.keepPending("services")
						.keepPending("traced")
						.keepPending("chartRuntime")
						.keepPending("themeColors")
					s.send(RailwayServiceMessage.ClickedRetryTimeseries())
					s.expectHas(RefreshRailway).resolve(RefreshRailway, Component.noop)
				}),
			),
		).resolves.toBeUndefined())

	it("dragging across Railway charts zooms the URL while keeping environmentId", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* Story.make(
						RailwayServicePageNoDeps,
						serviceFixtureProps("org_acme", { ...SEARCH, timePreset: "6h" }),
					)
					s.loaded("window", { window: WINDOW, nowMs: NOW, locale: "en-US" })
					s.keepPending("services")
						.keepPending("series")
						.keepPending("traced")
						.keepPending("chartRuntime")
						.keepPending("themeColors")
					s.send(
						RailwayServiceMessage.GotLinkedCursor({
							message: LinkedCursorMessage.SelectedChartRange({
								startMs: Date.UTC(2026, 9, 1, 9),
								endMs: Date.UTC(2026, 9, 1, 10),
							}),
						}),
					).expectExact(Navigate)
					const args = Option.getOrUndefined(
						Arr.findFirst(s.pending, (pending) => pending.command.name === Navigate.key),
					)?.command.args
					s.resolve(Navigate, Component.noop)
					const url =
						typeof args === "object" && args !== null && "url" in args ? String(args.url) : ""
					assert.include(url, "/infra/railway/svc_api?")
					assert.include(url, "environmentId=env_prod")
					assert.include(url, "startTime=")
					assert.notInclude(url, "timePreset=6h")
				}),
			),
		).resolves.toBeUndefined())
})
