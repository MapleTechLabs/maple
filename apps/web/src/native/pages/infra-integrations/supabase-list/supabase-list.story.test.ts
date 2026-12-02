// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// What `/infra/supabase` draws and asks for, ported from the Foldkit page's scene tests.
import { Component } from "@effect/ui"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator, Story } from "@effect/ui/testing"
import { Array as Arr, Effect, Option, type Scope } from "effect"
import { assert, describe, expect, it } from "vitest"
import { RefreshSupabase, RefreshSupabaseStatus, RetrySupabaseIssues } from "../../../queries/supabase"
import { insights, issues, NOW, row, status, WINDOW } from "./fixture-data"
import { supabaseFixtureProps } from "./fixtures"
import { SupabaseListMessage, SupabaseListPageNoDeps } from "./SupabaseListPage"

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const windowed = { window: WINDOW, nowMs: NOW, locale: "en-US" }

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

describe("supabase list", () => {
	it("shows the empty state for a connected organization without projects, not a fleet verdict", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(
						SupabaseListPageNoDeps,
						supabaseFixtureProps("org_acme", {}),
					)
					s.loaded("window", windowed)
					s.loaded("status", status({}, []))
					s.loaded("projects", [])
					s.expect(Locator.text("No Supabase projects yet")).toHaveCount(1)
					s.expect(Locator.text("healthy")).toHaveCount(0)
					s.keepPending("issues").keepPending("insights")
				}),
			),
		).resolves.toBeUndefined())

	it("is the connect on-ramp when not connected, and reads no advisors", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(
						SupabaseListPageNoDeps,
						supabaseFixtureProps("org_acme", {}),
					)
					s.loaded("window", windowed)
					s.loaded("status", status({ connected: false, organization: null }, []))
					assert.isUndefined(argsOf(s, "insights"))
					s.expect(HtmlLocator.role("link", { name: /Connect Supabase/ })).toHaveCount(1)
					s.expect(HtmlLocator.role("table", { name: "Supabase projects" })).toHaveCount(0)
					s.keepPending("projects").keepPending("issues")
				}),
			),
		).resolves.toBeUndefined())

	it("reads metrics and log issues beside the status, advisors once it is connected", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* Story.make(SupabaseListPageNoDeps, supabaseFixtureProps("org_acme", {}))
					assert.deepStrictEqual(argsOf(s, "status"), { orgId: "org_acme" })
					s.loaded("window", windowed)
					assert.deepStrictEqual(argsOf(s, "projects"), { orgId: "org_acme", ...WINDOW })
					assert.deepStrictEqual(argsOf(s, "issues"), { orgId: "org_acme", ...WINDOW })
					assert.isUndefined(argsOf(s, "insights"))
					s.loaded("status", status())
					assert.deepStrictEqual(argsOf(s, "insights"), {
						orgId: "org_acme",
						refs: ["storefrontaaaaaaaaaa", "newprojectaaaaaaaaaa", "sandboxaaaaaaaaaaaaa"],
					})
					s.keepPending("projects").keepPending("issues").keepPending("insights")
				}),
			),
		).resolves.toBeUndefined())

	it("reads each project as healthy, degraded near its connection limit, or paused", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(
						SupabaseListPageNoDeps,
						supabaseFixtureProps("org_acme", {}),
					)
					s.loaded("window", windowed)
					s.loaded("status", status())
					s.loaded("projects", [
						row("storefrontaaaaaaaaaa"),
						row("newprojectaaaaaaaaaa", { connectionsMax: 58 }),
					])
					s.expect(Locator.text("1 of 3")).toHaveCount(1)
					s.expect(Locator.text("new-project near its connection limit and 1 more")).toHaveCount(1)
					s.expect(Locator.text("58 / 60")).toHaveCount(1)
					s.expect(Locator.text("Healthy", { exact: true })).toHaveCount(1)
					s.expect(Locator.text("Degraded", { exact: true })).toHaveCount(1)
					s.expect(Locator.text("Paused", { exact: true })).toHaveCount(1)
					s.expect(Locator.text("Off", { exact: true })).toHaveCount(1)
					s.keepPending("issues").keepPending("insights")
				}),
			),
		).resolves.toBeUndefined())

	it("lists recurring errors across projects and the advisors' findings", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(
						SupabaseListPageNoDeps,
						supabaseFixtureProps("org_acme", {}),
					)
					s.loaded("window", windowed)
					s.loaded("status", status())
					s.loaded("projects", [row("storefrontaaaaaaaaaa")])
					s.loaded("issues", issues(2))
					s.loaded("insights", {
						insights: [insights("storefrontaaaaaaaaaa")],
						failedRefs: ["newprojectaaaaaaaaaa"],
					})
					s.expect(Locator.text('relation "orders_0" does not exist')).toHaveCount(1)
					s.expect(Locator.text("120×")).toHaveCount(1)
					s.expect(Locator.text("RLS disabled in public")).toHaveCount(1)
					s.expect(Locator.text("Advisors could not be read for 1 project.")).toHaveCount(1)
				}),
			),
		).resolves.toBeUndefined())

	it("retries one panel's read alone, and the status and metrics from their own failures", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* Story.make(SupabaseListPageNoDeps, supabaseFixtureProps("org_acme", {}))
					s.loaded("window", windowed)
					s.loaded("status", status())
					s.loaded("projects", [row("storefrontaaaaaaaaaa")])
					s.loaded("issues", issues(1))
					s.loaded("insights", { insights: [], failedRefs: [] })
					s.send(SupabaseListMessage.ClickedRetryIssues())
					s.expectExact(RetrySupabaseIssues).resolve(RetrySupabaseIssues, Component.noop)
					s.send(SupabaseListMessage.ClickedRetryStatus())
					s.expectExact(RefreshSupabaseStatus).resolve(RefreshSupabaseStatus, Component.noop)
					s.send(SupabaseListMessage.ClickedRetryProjects())
					s.expectExact(RefreshSupabase).resolve(RefreshSupabase, Component.noop)
				}),
			),
		).resolves.toBeUndefined())

	it("polls while a switched-on project waits for its first scrape", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* Story.make(SupabaseListPageNoDeps, supabaseFixtureProps("org_acme", {}))
					s.loaded("window", windowed)
					s.loaded("status", status())
					s.loaded("projects", [row("storefrontaaaaaaaaaa")])
					s.loaded("issues", issues(0))
					s.loaded("insights", { insights: [], failedRefs: [] })
					assert.include(s.subscriptions, "supabase-waiting-refresh:true")
					s.send(SupabaseListMessage.TickedWaitingRefresh())
					s.expectHas(RefreshSupabase).resolve(RefreshSupabase, Component.noop)
					s.expectHas(RefreshSupabaseStatus).resolve(RefreshSupabaseStatus, Component.noop)
				}),
			),
		).resolves.toBeUndefined())
})
