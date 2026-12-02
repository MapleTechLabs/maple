// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// What `/infra/gcp` asks for and when, ported from the Foldkit scene tests and the list lab's tests.
import { Component } from "@effect/ui"
import { Story } from "@effect/ui/testing"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Effect, Option, type Scope } from "effect"
import { assert, describe, expect, it } from "vitest"
import type { FleetRead } from "../../../../page/infra-integrations/gcp/data"
import { Navigate } from "../../../app-requests"
import { RefreshGcpFleet, RefreshGcpInfra, RefreshGcpStatus } from "../../../queries/gcp-infra"
import { CompleteGcpReloadSpin, GcpListMessage as Msg, type GcpSearch } from "./def"
import { isSettling } from "./derive"
import { CONNECTED, gcpStatus, NOW } from "./fixture-data"
import { gcpListFixtureProps } from "./fixtures"
import { GcpListPageNoDeps, viewHref } from "./GcpListPage"

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const WINDOW = { startTime: "2026-10-14 11:00:00", endTime: "2026-10-14 12:00:00" }

const FLEET: ReadonlyArray<FleetRead> = [
	{
		service: "cloudRun",
		points: [
			{
				keys: ["checkout-api", "acme-prod", "us-central1"],
				metric: "run.googleapis.com/request_count",
				label: "2xx",
				total: 10,
				samples: 1,
			},
		],
		failed: false,
	},
]

const entered = (search: GcpSearch = {}) =>
	Effect.gen(function* () {
		const s = yield* Story.make(GcpListPageNoDeps, { ...gcpListFixtureProps("org_acme", {}), search })
		s.keepPending("chartRuntime").keepPending("themeColors")
		s.loaded("window", { window: WINDOW, nowMs: NOW, locale: "de-DE" })
		return s
	})

type Steps = Effect.Success<ReturnType<typeof entered>>

const argsOf = (s: Pick<Steps, "queryInfo">, name: string): Record<string, unknown> | undefined => {
	const args = Option.getOrUndefined(Arr.findFirst(s.queryInfo, (query) => query.name === name))?.args
	return typeof args === "object" && args !== null ? { ...args } : undefined
}

/** The pending navigation, resolved: its URL. */
const navigatedTo = (s: Steps) => {
	const args = Option.getOrUndefined(
		Arr.findFirst(s.pending, (pending) => pending.command.name === Navigate.key),
	)?.command.args
	s.resolve(Navigate, Component.noop)
	return typeof args === "object" && args !== null && "url" in args ? String(args.url) : undefined
}

describe("google cloud list", () => {
	it("a connected status reads the fleet and nothing else until it lands", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* entered()
					assert.isUndefined(argsOf(s, "fleet"))
					s.loaded("status", CONNECTED)
					assert.deepInclude(argsOf(s, "fleet"), WINDOW)
					assert.isUndefined(argsOf(s, "sparks"))
					assert.isUndefined(argsOf(s, "resources"))
					s.keepPending("fleet")
				}),
			),
		).resolves.toBeUndefined())

	it("an org with no connection reads nothing more", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* entered()
					s.loaded("status", gcpStatus([]))
					assert.isUndefined(argsOf(s, "fleet"))
				}),
			),
		).resolves.toBeUndefined())

	it("the landed fleet picks the services view and reads its sparklines", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* entered()
					s.loaded("status", CONNECTED)
					s.loaded("fleet", FLEET)
					assert.deepInclude(argsOf(s, "sparks"), {
						...WINDOW,
						services: ["cloudRun", "cloudFunctions"],
					})
					s.keepPending("sparks")
				}),
			),
		).resolves.toBeUndefined())

	it("a failed fleet read waits for Try again", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* entered()
					s.loaded("status", CONNECTED)
					s.loadFailed("fleet", toLoadFailure("boom"))
					assert.isUndefined(argsOf(s, "sparks"))
					s.send(Msg.ClickedRetryFleet())
						.expectHas(RefreshGcpFleet)
						.resolve(RefreshGcpFleet, Component.noop)
				}),
			),
		).resolves.toBeUndefined())

	it("a view tab links to ?view= and drops the old ?tab=, scope and search", () => {
		expect(viewHref({ tab: "cloudRun", scope: "slow", q: "x" }, "cloudSql")).toBe(
			"/infra/gcp?view=cloudSql",
		)
	})

	it("a project picked in the title menu writes ?project=, dropping the scope; Manage connections leaves", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* entered({ scope: "slow" })
					s.keepPending("status")
					s.send(Msg.SelectedProject({ project: "acme-data" })).expectExact(Navigate)
					assert.strictEqual(navigatedTo(s), "/infra/gcp?project=acme-data")
					s.send(Msg.ClickedManageConnections()).expectExact(Navigate)
					assert.strictEqual(navigatedTo(s), "/sources/new?integration=gcp")
				}),
			),
		).resolves.toBeUndefined())

	it("a search filters until it is cleared; a resource filter of all leaves the URL", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* entered({ view: "resources", type: "x" })
					s.keepPending("status")
					s.send(Msg.ChangedSearch({ value: "checkout" })).expectExact(Navigate)
					assert.strictEqual(navigatedTo(s), "/infra/gcp?view=resources&q=checkout&type=x")
					s.send(Msg.SelectedResourceType({ value: "all" })).expectExact(Navigate)
					assert.strictEqual(navigatedTo(s), "/infra/gcp?view=resources")
				}),
			),
		).resolves.toBeUndefined())

	it("Reload re-reads every Google Cloud read and spins until its own spin ends", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* entered()
					s.keepPending("status")
					s.send(Msg.ClickedReload())
					assert.isTrue(s.model.isReloading)
					s.expectHas(RefreshGcpInfra).resolve(RefreshGcpInfra, Component.noop)
					s.resolve(CompleteGcpReloadSpin, Msg.CompletedReloadSpin({ version: 0 }))
					assert.isTrue(s.model.isReloading)
					s.keepPending("window")
				}),
			),
		).resolves.toBeUndefined())

	it("the status poll reads the connection again; the live clock ages a connector out of settling", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* entered()
					s.keepPending("status")
					s.send(Msg.TickedStatusRefresh())
						.expectHas(RefreshGcpStatus)
						.resolve(RefreshGcpStatus, Component.noop)
					s.send(Msg.TickedLiveClock({ nowMs: NOW + 11 * 60_000 }))
					assert.strictEqual(s.model.tickedMs, NOW + 11 * 60_000)
					// Read access just confirmed, nothing read yet and an error: waiting, then failing past the grace.
					const waiting = gcpStatus([
						{
							setup_reported_at: new Date(NOW - 60_000).toISOString(),
							last_metrics_received_at: null,
							last_metrics_error: "permission denied",
						},
					])
					expect(isSettling(waiting, NOW)).toBe(true)
					expect(isSettling(waiting, NOW + 11 * 60_000)).toBe(false)
				}),
			),
		).resolves.toBeUndefined())
})
