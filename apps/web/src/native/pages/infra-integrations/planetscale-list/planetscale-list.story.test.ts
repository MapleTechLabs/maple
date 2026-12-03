// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// What `/infra/planetscale` draws and asks for, ported from the Foldkit page's scene tests.
import { Component } from "@effect/ui"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator, Story } from "@effect/ui/testing"
import { Array as Arr, Effect, Option, type Scope } from "effect"
import { assert, describe, expect, it } from "vitest"
import { Navigate } from "../../../app-requests"
import { RefreshPlanetscaleStats } from "../../../queries/planetscale"
import { inventory, NOW, status, WINDOW } from "./fixture-data"
import { planetscaleFixtureProps } from "./fixtures"
import { PlanetscaleListMessage, PlanetscaleListPageNoDeps } from "./PlanetscaleListPage"

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const windowed = { window: WINDOW, nowMs: NOW, locale: "en-US" }
const props = planetscaleFixtureProps("org_acme", {})
const NEVER = status({ api_metrics: { last_polled_at: null, last_error: null } })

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

describe("planetscale list", () => {
	it("a connected status brings the inventory and the window's stats", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* Story.make(PlanetscaleListPageNoDeps, props)
					assert.deepStrictEqual(argsOf(s, "status"), { orgId: "org_acme" })
					s.loaded("window", windowed)
					assert.isUndefined(argsOf(s, "databases"))
					assert.isUndefined(argsOf(s, "stats"))
					s.loaded("status", status())
					assert.deepStrictEqual(argsOf(s, "databases"), { orgId: "org_acme" })
					assert.deepStrictEqual(argsOf(s, "stats"), { orgId: "org_acme", ...WINDOW })
					s.keepPending("databases").keepPending("stats")
				}),
			),
		).resolves.toBeUndefined())

	it("a disconnected org asks for nothing more and offers the connection", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(PlanetscaleListPageNoDeps, props)
					s.loaded("window", windowed)
					s.loaded("status", status({ connected: false, organization: null }))
					assert.isUndefined(argsOf(s, "databases"))
					assert.isUndefined(argsOf(s, "stats"))
					s.expect(HtmlLocator.role("link", { name: /Connect PlanetScale/ })).toHaveAttribute(
						"href",
						"/sources/new?integration=planetscale",
					)
				}),
			),
		).resolves.toBeUndefined())

	it("an empty inventory says nothing was discovered", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(PlanetscaleListPageNoDeps, props)
					s.loaded("window", windowed)
					s.loaded("status", status())
					s.loaded("databases", inventory([]))
					s.loaded("stats", [])
					s.expect(Locator.text("No databases discovered yet")).toHaveCount(1)
				}),
			),
		).resolves.toBeUndefined())

	it("before any scrape the table sorts by name; a head click re-sorts it", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* Story.make(PlanetscaleListPageNoDeps, props)
					s.loaded("window", windowed)
					s.loaded("status", NEVER)
					s.keepPending("databases").keepPending("stats")
					s.send(PlanetscaleListMessage.ClickedSort({ key: "name" }))
					assert.deepStrictEqual(s.model.sort, { key: "name", dir: "asc" })
					s.send(PlanetscaleListMessage.ClickedSort({ key: "storageUsedPercent" }))
					assert.deepStrictEqual(s.model.sort, { key: "storageUsedPercent", dir: "desc" })
				}),
			),
		).resolves.toBeUndefined())

	it("Try again re-reads the stats alone", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* Story.make(PlanetscaleListPageNoDeps, props)
					s.loaded("window", windowed)
					s.loaded("status", status())
					s.keepPending("databases").keepPending("stats")
					s.send(PlanetscaleListMessage.ClickedRetryStats())
					s.expectExact(RefreshPlanetscaleStats).resolve(RefreshPlanetscaleStats, Component.noop)
				}),
			),
		).resolves.toBeUndefined())

	it("resetting the range writes the default preset to the URL", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* Story.make(PlanetscaleListPageNoDeps, props)
					s.keepPending("window").keepPending("status")
					s.send(PlanetscaleListMessage.ClickedResetTimeRange())
					assert.deepStrictEqual(s.pending[0]?.command.args, {
						url: "/infra/planetscale?timePreset=12h",
						isReplace: false,
					})
					s.expectExact(Navigate).resolve(Navigate, Component.noop)
				}),
			),
		).resolves.toBeUndefined())
})
