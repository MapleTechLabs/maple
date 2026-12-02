// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// What `/infra/railway` draws and asks for, ported from the Foldkit page's scene tests.
import { Component } from "@effect/ui"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator, Story } from "@effect/ui/testing"
import { Array as Arr, Effect, Option, type Scope } from "effect"
import { assert, describe, expect, it } from "vitest"
import type { RailwayServiceRow } from "../../../../page/infra-integrations/railway/model"
import { Navigate } from "../../../app-requests"
import { RefreshRailway, RefreshRailwayStatus } from "../../../queries/railway"
import { environment, NOW, type RailwaySearch, service, status, WINDOW } from "./fixture-data"
import { railwayFixtureProps } from "./fixtures"
import { CompleteRailwayReloadSpin, RailwayListMessage, RailwayListPageNoDeps } from "./RailwayListPage"

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const LATER = { startTime: "2026-10-01 06:05:00", endTime: "2026-10-01 12:05:00" }
const windowOf = (window: typeof WINDOW) => ({ window, nowMs: NOW, locale: "en-US" })

/** The page drawn with the window and a connected status answered, and `rows` listed. */
const drawn = (rows: ReadonlyArray<RailwayServiceRow>, search: RailwaySearch = {}) =>
	Effect.gen(function* () {
		const s = yield* HtmlScene.make(RailwayListPageNoDeps, railwayFixtureProps("org_acme", search))
		s.loaded("window", windowOf(WINDOW))
		s.loaded("status", status())
		s.loaded("services", rows)
		return s
	})

/** The page's Model steps on the same answers. */
const listed = (rows: ReadonlyArray<RailwayServiceRow>, search: RailwaySearch = {}) =>
	Effect.gen(function* () {
		const s = yield* Story.make(RailwayListPageNoDeps, railwayFixtureProps("org_acme", search))
		s.loaded("window", windowOf(WINDOW))
		s.loaded("status", status())
		s.loaded("services", rows)
		return s
	})

/** A query's args for the current Model and props; `undefined` while it is disabled. */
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

/** The pending navigation's URL, resolved. */
const navigatedTo = (s: Effect.Success<ReturnType<typeof listed>>): string => {
	const args = Option.getOrUndefined(
		Arr.findFirst(s.pending, (pending) => pending.command.name === Navigate.key),
	)?.command.args
	s.resolve(Navigate, Component.noop)
	return typeof args === "object" && args !== null && "url" in args ? String(args.url) : ""
}

describe("railway list", () => {
	it("reads the status and the window on entry; services wait for a connected status", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* Story.make(RailwayListPageNoDeps, railwayFixtureProps("org_acme", {}))
					assert.deepStrictEqual(argsOf(s, "status"), { orgId: "org_acme" })
					s.loaded("window", windowOf(WINDOW))
					assert.isUndefined(argsOf(s, "services"))
					s.loaded("status", status())
					assert.deepStrictEqual(argsOf(s, "services"), { orgId: "org_acme", ...WINDOW })
					s.keepPending("services")
				}),
			),
		).resolves.toBeUndefined())

	it("never reads services for a disconnected org, and links to the connect flow", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(
						RailwayListPageNoDeps,
						railwayFixtureProps("org_acme", {}),
					)
					s.loaded("window", windowOf(WINDOW))
					s.loaded("status", status({ connected: false }, []))
					assert.isUndefined(argsOf(s, "services"))
					s.expect(HtmlLocator.role("link", { name: "Connect Railway" })).toHaveAttribute(
						"href",
						"/sources/new?integration=railway",
					)
				}),
			),
		).resolves.toBeUndefined())

	it("reads services for the window it resolved last", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* listed([service("api", 1)])
					s.loaded("window", windowOf(LATER))
					assert.deepStrictEqual(argsOf(s, "services"), { orgId: "org_acme", ...LATER })
					s.keepPending("services")
				}),
			),
		).resolves.toBeUndefined())

	it("renders loaded rows under their environment, heaviest first", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn([service("api", 1e9), service("postgres", 3e9)])
					s.expect(Locator.text("2 services", { exact: true })).toHaveCount(1)
					s.expect(HtmlLocator.role("link", { name: /postgres/ })).toHaveAttribute(
						"href",
						"/infra/railway/svc_postgres?environmentId=env_prod",
					)
				}),
			),
		).resolves.toBeUndefined())

	it("says an empty window is empty instead of drawing an empty table", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn([])
					s.expect(Locator.text("No Railway metrics in this window")).toHaveCount(1)
				}),
			),
		).resolves.toBeUndefined())

	it("writes the search to the URL as q, and clearing drops it", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* listed([service("api", 1)])
					s.send(RailwayListMessage.ChangedSearch({ value: "pg" }))
					assert.strictEqual(navigatedTo(s), "/infra/railway?q=pg")
					s.send(RailwayListMessage.ClickedClearSearch())
					assert.strictEqual(navigatedTo(s), "/infra/railway")
				}),
			),
		).resolves.toBeUndefined())

	it("sorts descending first, names ascending, and a second click flips", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* listed([service("api", 1)])
					s.send(RailwayListMessage.ClickedSort({ key: "cpuMax" }))
					assert.deepStrictEqual(s.model.sort, { key: "cpuMax", dir: "desc" })
					s.send(RailwayListMessage.ClickedSort({ key: "displayName" }))
					assert.deepStrictEqual(s.model.sort, { key: "displayName", dir: "asc" })
					s.send(RailwayListMessage.ClickedSort({ key: "displayName" }))
					assert.strictEqual(s.model.sort.dir, "desc")
				}),
			),
		).resolves.toBeUndefined())

	it("reloads: the window re-reads, the Railway reads are invalidated, and the spin ends", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* listed([service("api", 1)])
					s.send(RailwayListMessage.ClickedReload())
					assert.strictEqual(s.model.refreshVersion, 1)
					s.expectHas(RefreshRailway).resolve(RefreshRailway, Component.noop)
					s.resolve(
						CompleteRailwayReloadSpin,
						RailwayListMessage.CompletedReloadSpin({ version: 1 }),
					)
					assert.isFalse(s.model.isReloading)
					s.keepPending("window")
				}),
			),
		).resolves.toBeUndefined())

	it("polls an empty page, and the status too while environments sync", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* Story.make(RailwayListPageNoDeps, railwayFixtureProps("org_acme", {}))
					s.loaded("window", windowOf(WINDOW))
					s.loaded("status", status({}, [environment("env_prod", { lastSyncedAt: null })]))
					s.loaded("services", [])
					assert.include(s.subscriptions, 'railway-empty-refresh:"syncing"')
					s.send(RailwayListMessage.TickedEmptyRefresh({ includeStatus: true }))
					s.expectHas(RefreshRailway).resolve(RefreshRailway, Component.noop)
					s.expectHas(RefreshRailwayStatus).resolve(RefreshRailwayStatus, Component.noop)
				}),
			),
		).resolves.toBeUndefined())
})
