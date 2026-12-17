// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// What `/infra/supabase/$projectRef` draws and asks for, ported from the Foldkit page's scene tests.
import { Component } from "effect/ui"
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator, Story } from "effect/ui/testing"
import { SupabaseLogIssuesResponse, SupabaseProjectCallersResponse } from "@maple/domain/http"
import { chartBucketSeconds } from "@maple/views/charts/infra-metric-series"
import { LinkedCursorMessage, MountLinkedZoom } from "@maple/views/kit/charts/LinkedCursor"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { decodeLogAttributeFilters } from "@maple/views/lib/log-attribute-filters"
import { Number as Num, Array as Arr, Effect, Option, Schema, type Scope } from "effect"
import { assert, describe, expect, it } from "vitest"
import { Navigate } from "../../../app-requests"
import { RefreshSupabaseProject, RetrySupabaseProjectSection } from "../../../queries/supabase-project"
import { project, row, status } from "../supabase-list/fixture-data"
import { insights, NOW, REF, SERIES, TOP_PATHS, traffic } from "./fixture-data"
import { projectFixtureProps } from "./fixtures"
import {
	CompleteSupabaseProjectReloadSpin,
	projectLogsHref,
	SupabaseProjectMessage,
	SupabaseProjectPageNoDeps,
} from "./SupabaseProjectPage"

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const WINDOW = { startTime: "2026-10-01 06:00:00", endTime: "2026-10-01 12:00:00" }
const windowed = { window: WINDOW, nowMs: NOW, locale: "en-US" }
const props = projectFixtureProps("org_acme", {})
const decodeList = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(Schema.String)))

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

const withLogs = (logsEnabled: boolean) =>
	status({}, [project(REF, "storefront", true, "ACTIVE_HEALTHY", logsEnabled)])

const EMPTY_INSIGHTS = insights({ advisors: { error: [], warn: [], info: [] }, topQueries: [] })
const NO_CALLERS = new SupabaseProjectCallersResponse({ callers: [] })
const NO_ISSUES = new SupabaseLogIssuesResponse({ issues: [] })

/** The reads a Story leaves unanswered. */
const READS = [
	"status",
	"insights",
	"projects",
	"timeseries",
	"traffic",
	"callers",
	"topPaths",
	"issues",
	"chartRuntime",
	"themeColors",
] as const

/** A scene with every read answered for an empty project: no traffic, callers, issues or advisors. */
const quietScene = (logsEnabled: boolean) =>
	Effect.map(HtmlScene.make(SupabaseProjectPageNoDeps, props), (s) => {
		s.loaded("window", windowed)
		s.keepPending("chartRuntime").keepPending("themeColors")
		s.loaded("status", withLogs(logsEnabled))
		s.loaded("projects", [row(REF)])
		s.loaded("timeseries", SERIES)
		s.loaded("traffic", traffic(0))
		s.loaded("callers", NO_CALLERS)
		s.loaded("issues", NO_ISSUES)
		s.loaded("insights", EMPTY_INSIGHTS)
		s.keepPending("topPaths")
		s.expectMount(MountLinkedZoom({ timeZone: "UTC" }))
		return s
	})

describe("supabase project", () => {
	it("asks for the status and advisors at entry, the windowed reads once the window resolves", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* Story.make(SupabaseProjectPageNoDeps, props)
					assert.deepStrictEqual(argsOf(s, "status"), { orgId: "org_acme" })
					assert.deepStrictEqual(argsOf(s, "insights"), { orgId: "org_acme", projectRef: REF })
					assert.isUndefined(argsOf(s, "timeseries"))
					s.loaded("window", windowed)
					const ranged = { orgId: "org_acme", ...WINDOW, projectRef: REF }
					const bucketSeconds = Num.ReducerMax.combine(
						60,
						chartBucketSeconds(WINDOW.startTime, WINDOW.endTime),
					)
					const bucketed = { ...ranged, bucketSeconds }
					assert.deepStrictEqual(argsOf(s, "projects"), { orgId: "org_acme", ...WINDOW })
					assert.deepStrictEqual(argsOf(s, "timeseries"), bucketed)
					assert.deepStrictEqual(argsOf(s, "traffic"), bucketed)
					assert.deepStrictEqual(argsOf(s, "callers"), bucketed)
					assert.deepStrictEqual(argsOf(s, "topPaths"), ranged)
					assert.deepStrictEqual(argsOf(s, "issues"), ranged)
					Arr.forEach(READS, (name) => s.keepPending(name))
				}),
			),
		).resolves.toBeUndefined())

	it("a quiet project with logs on says nothing needs attention and explains the empty panels", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* quietScene(true)
					s.expect(Locator.text("Nothing needs attention")).toHaveCount(1)
					s.expect(Locator.text("No API requests in this window")).toHaveCount(1)
					s.expect(Locator.text("No warnings or errors in this window")).toHaveCount(1)
					s.expect(HtmlLocator.role("link", { name: "Instrument a service" })).toHaveCount(1)
					s.expect(HtmlLocator.role("link", { name: "View logs" })).toHaveCount(1)
				}),
			),
		).resolves.toBeUndefined())

	it("with logs off, the log-backed panels point at the switch instead of claiming silence", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* quietScene(false)
					s.expect(Locator.text("No API requests in this window")).toHaveCount(0)
					s.expect(HtmlLocator.role("link", { name: "View logs" })).toHaveCount(0)
					s.expect(HtmlLocator.role("link", { name: /Open in Supabase/ })).toHaveCount(1)
				}),
			),
		).resolves.toBeUndefined())

	it("a failed advisors read does not also claim nothing needs attention, and Try again reads it alone", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(SupabaseProjectPageNoDeps, props)
					s.loaded("window", windowed)
					s.keepPending("chartRuntime").keepPending("themeColors")
					s.loaded("status", withLogs(true))
					s.loaded("projects", [row(REF)])
					s.loaded("timeseries", SERIES)
					s.loaded("traffic", traffic(0))
					s.loaded("callers", NO_CALLERS)
					s.loaded("issues", NO_ISSUES)
					s.loadFailed("insights", toLoadFailure("boom"))
					s.keepPending("topPaths")
					s.expectMount(MountLinkedZoom({ timeZone: "UTC" }))
					s.expect(Locator.text("Nothing needs attention")).toHaveCount(0)
					s.expect(Locator.text("Couldn't load advisors")).toHaveCount(1)
				}),
			),
		).resolves.toBeUndefined())

	it("Try again re-reads only the failed panel's read", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* Story.make(SupabaseProjectPageNoDeps, props)
					s.loaded("window", windowed)
					Arr.forEach(READS, (name) => s.keepPending(name))
					s.send(SupabaseProjectMessage.ClickedRetry({ section: "insights" }))
					assert.deepStrictEqual(s.pending[0]?.command.args, { section: "insights" })
					s.expectExact(RetrySupabaseProjectSection).resolve(
						RetrySupabaseProjectSection,
						Component.noop,
					)
				}),
			),
		).resolves.toBeUndefined())

	it("opens the busiest paths under the bars", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* quietScene(true)
					s.loaded("traffic", traffic(6_400))
					s.click(HtmlLocator.role("button", { name: "Top paths →" }))
					s.loaded("topPaths", TOP_PATHS)
					s.expect(Locator.text("/rest/v1/orders")).toHaveCount(1)
					s.expect(HtmlLocator.role("button", { name: "Hide top paths" })).toHaveCount(1)
				}),
			),
		).resolves.toBeUndefined())

	it("Reload reads every windowed panel again", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* quietScene(true)
					s.click(HtmlLocator.role("button", { name: /Reload/ }))
					s.expectHas(RefreshSupabaseProject).resolve(RefreshSupabaseProject, Component.noop)
					s.resolve(
						CompleteSupabaseProjectReloadSpin,
						SupabaseProjectMessage.CompletedReloadSpin({ version: 1 }),
					)
					s.keepPending("window")
				}),
			),
		).resolves.toBeUndefined())

	it("opens the logs page on the project's Supabase logs over the same time range", () => {
		const url = new URL(projectLogsHref({ timePreset: "6h" }, REF), "https://app.maple.dev")
		expect(url.pathname).toBe("/logs")
		expect(url.searchParams.get("timePreset")).toBe("6h")
		expect(decodeList(url.searchParams.get("services"))).toEqual(["supabase"])
		expect(decodeLogAttributeFilters(decodeList(url.searchParams.get("attrs")))).toEqual([
			{ source: "resource", key: "supabase.project.ref", value: REF, negated: false },
		])
	})

	it("dragging across Postgres charts zooms the URL to the selected range", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* Story.make(
						SupabaseProjectPageNoDeps,
						projectFixtureProps("org_acme", { search: { timePreset: "6h" } }),
					)
					s.loaded("window", windowed)
					Arr.forEach(READS, (name) => s.keepPending(name))
					s.send(
						SupabaseProjectMessage.GotLinkedCursor({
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
					assert.include(url, `/infra/supabase/${REF}?`)
					assert.include(url, "startTime=")
					assert.notInclude(url, "timePreset=6h")
				}),
			),
		).resolves.toBeUndefined())
})
