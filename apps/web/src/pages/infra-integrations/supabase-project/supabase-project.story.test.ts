import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator, Story } from "effect/ui/testing"
import { SupabaseLogIssuesResponse, SupabaseProjectCallersResponse } from "@maple/domain/http"
import { chartBucketSeconds } from "@maple/views/charts/infra-metric-series"
import { MountLinkedZoom } from "@maple/views/kit/charts/LinkedCursor"

import { Number as Num, Array as Arr, Effect, Option, type Scope } from "effect"
import { assert, describe, expect, it } from "vitest"

import { project, row, status } from "../supabase-list/fixture-data"
import { insights, NOW, REF, SERIES, TOP_PATHS, traffic } from "./fixture-data"
import { projectFixtureProps } from "./fixtures"
import { SupabaseProjectPageNoDeps } from "./SupabaseProjectPage"

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const WINDOW = { startTime: "2026-10-01 06:00:00", endTime: "2026-10-01 12:00:00" }
const windowed = { window: WINDOW, nowMs: NOW, locale: "en-US" }
const props = projectFixtureProps("org_acme", {})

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
})
