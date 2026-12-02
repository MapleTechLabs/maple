// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The Foldkit CI tab's scene and update tests, on the native page.
import { CodeReviewCiAnalytics, CodeReviewCiRun, CodeReviewCiRunsResponse } from "@maple/domain/http"
import { Component } from "@effect/ui"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Story } from "@effect/ui/testing"
import { Array as Arr, Effect, Option, Schema, type Scope } from "effect"
import { AsyncResult } from "effect/reactivity"
import { assert, describe, expect, it } from "vitest"
import { Navigate } from "../../../app-requests"
import { traceKept } from "../kit/Parts"
import { failure } from "../analytics/states"
import { GITHUB, NOW, ORG, WINDOW } from "../fixture-data"
import { CiPageNoDeps } from "./CiPage"
import {
	CiMessage as Msg,
	ENTRY_MODEL,
	filterKeyOf,
	RetryCiAnalytics,
	RetryCiRunsPage,
	runsFilterOf,
	type Search,
} from "./def"
import { CI_ANALYTICS, CI_RUNS, MORE_CI_RUNS, NO_CI_ANALYTICS, RUNS_CURSOR } from "./fixture-data"
import { ciFixtureProps } from "./fixtures"

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const START = Date.UTC(2026, 8, 1, 12)
const WINDOW_QUERY = { startTime: START, endTime: NOW }
const FIRST_PAGE = { orgId: ORG, query: { ...WINDOW_QUERY, limit: 50 } }
const UNFILTERED = { repositoryId: undefined, pipeline: undefined, branch: undefined, result: undefined }
/** The first page's args as the page builds them: the unset filters are there, undefined. */
const FIRST_PAGE_ARGS = { orgId: ORG, query: { ...WINDOW_QUERY, ...UNFILTERED, limit: 50 } }

/** The tab entered on `search` with its window, GitHub and chart reads answered. */
const entered = (search: Search = {}) =>
	Effect.gen(function* () {
		const s = yield* Story.make(CiPageNoDeps, ciFixtureProps(ORG, { search }))
		s.given(ENTRY_MODEL, {})
		s.loaded("window", { window: WINDOW, nowMs: NOW })
		s.loaded("github", GITHUB)
		s.loaded("chartRuntime", {})
		s.keepPending("themeColors")
		return s
	})

type Scene = Effect.Success<ReturnType<typeof entered>>

const argsOf = (s: Scene, name: string) =>
	Option.getOrUndefined(Arr.findFirst(s.queryInfo, (info) => info.name === name))?.args

/** The URL the one navigation asked for, answered. */
const navigatedTo = (s: Scene) => {
	s.expectExact(Navigate)
	const args = s.pending[0]?.command.args
	s.resolve(Navigate, Component.noop)
	return typeof args === "object" && args !== null && "url" in args ? args.url : undefined
}

describe("code review CI", () => {
	it("entry reads the analytics once (page and workflow list share it), not the runs yet", () =>
		run(
			Effect.gen(function* () {
				const s = yield* entered()
				const analytics = { orgId: ORG, query: WINDOW_QUERY }
				expect(argsOf(s, "analytics")).toEqual(analytics)
				expect(argsOf(s, "pipelines")).toEqual(analytics)
				expect(argsOf(s, "runs")).toEqual([])
				s.keepPending("analytics").keepPending("pipelines")
			}),
		))

	it("the runs list mounts with the analytics", () =>
		run(
			Effect.gen(function* () {
				const s = yield* entered()
				s.loaded("analytics", CI_ANALYTICS).loaded("pipelines", CI_ANALYTICS)
				expect(argsOf(s, "runs")).toEqual([FIRST_PAGE])
				s.keepPending("runs")
			}),
		))

	it("an empty window never asks for runs", () =>
		run(
			Effect.gen(function* () {
				const s = yield* entered()
				s.loaded("analytics", NO_CI_ANALYTICS).loaded("pipelines", NO_CI_ANALYTICS)
				expect(argsOf(s, "runs")).toEqual([])
			}),
		))

	it("clicking the selected workflow again clears it", () =>
		run(
			Effect.gen(function* () {
				const s = yield* entered({ pipeline: "E2E" })
				s.keepPending("analytics").keepPending("pipelines")
				s.send(Msg.ClickedWorkflow({ pipeline: "E2E" }))
				assert.strictEqual(navigatedTo(s), "/code-review/ci")
				s.send(Msg.ClickedWorkflow({ pipeline: "CI" }))
				assert.strictEqual(navigatedTo(s), "/code-review/ci?pipeline=CI")
			}),
		))

	it("More runs follows the cursor once; a new filter starts the list over", () =>
		run(
			Effect.gen(function* () {
				const s = yield* entered()
				s.loaded("analytics", CI_ANALYTICS).loaded("pipelines", CI_ANALYTICS)
				s.loaded("runs", FIRST_PAGE_ARGS, MORE_CI_RUNS)
				const filter = filterKeyOf(
					runsFilterOf({}, AsyncResult.success({ window: WINDOW, nowMs: NOW })),
				)
				s.send(Msg.ClickedMoreRuns({ cursor: RUNS_CURSOR, filter })).keepPending("runs")
				s.send(Msg.ClickedMoreRuns({ cursor: RUNS_CURSOR, filter }))
				const next = { orgId: ORG, query: { ...WINDOW_QUERY, limit: 50, cursor: RUNS_CURSOR } }
				expect(argsOf(s, "runs")).toEqual([FIRST_PAGE, next])
				// Cursors followed under another filter are dropped: only its first page is read.
				s.send(Msg.ClickedMoreRuns({ cursor: RUNS_CURSOR, filter: "another filter" }))
				expect(s.model.cursors).toEqual([RUNS_CURSOR])
				expect(s.model.cursorsFilter).toBe("another filter")
				expect(argsOf(s, "runs")).toEqual([FIRST_PAGE])
			}),
		))

	it("Try again refetches the read that failed, and only it", () =>
		run(
			Effect.gen(function* () {
				const s = yield* entered()
				s.loadFailed("analytics", failure).loaded("pipelines", CI_ANALYTICS)
				s.send(Msg.ClickedRetry({ query: WINDOW_QUERY })).expectExact(RetryCiAnalytics)
				assert.deepStrictEqual(s.pending[0]?.command.args, { orgId: ORG, query: WINDOW_QUERY })
				s.resolve(RetryCiAnalytics, Component.noop)
				s.send(Msg.ClickedRetryRuns({ query: FIRST_PAGE.query })).expectExact(RetryCiRunsPage)
				assert.deepStrictEqual(s.pending[0]?.command.args, FIRST_PAGE)
				s.resolve(RetryCiRunsPage, Component.noop)
			}),
		))
})

/** Workflows but no runs: the tab draws its tables and runs list with no chart to mount. */
const TABLES_ONLY = Schema.decodeSync(CodeReviewCiAnalytics)({
	...Schema.encodeSync(CodeReviewCiAnalytics)(CI_ANALYTICS),
	current: Schema.encodeSync(CodeReviewCiAnalytics)(NO_CI_ANALYTICS).current,
})

/** One run, a rerun with a pull request, started at `startedAt`. */
const withRun = (startedAt: number) =>
	CodeReviewCiRunsResponse.make({
		nextCursor: null,
		runs: Arr.map(CI_RUNS.runs.slice(1, 2), (run) => CodeReviewCiRun.make({ ...run, startedAt })),
	})

const pageWithRun = (startedAt: number) =>
	Effect.gen(function* () {
		const s = yield* HtmlScene.make(CiPageNoDeps, ciFixtureProps(ORG, {}))
		s.given(ENTRY_MODEL, {})
		s.loaded("window", { window: WINDOW, nowMs: NOW })
		s.loaded("github", GITHUB)
		s.loaded("analytics", TABLES_ONLY).loaded("pipelines", TABLES_ONLY)
		s.loaded("chartRuntime", {}).loaded("themeColors", {})
		s.loaded("runs", FIRST_PAGE_ARGS, withRun(startedAt))
		return s
	})

describe("a CI run's trace link", () => {
	const DAY_MS = 86_400_000
	const viewTrace = HtmlLocator.role("link", { name: "View trace" })

	it("opens the trace while traces still keep it, and is gone after", () =>
		expect(
			run(
				Effect.gen(function* () {
					const kept = yield* pageWithRun(NOW - 29 * DAY_MS)
					kept.expect(viewTrace).toExist()
					const expired = yield* pageWithRun(NOW - 60 * DAY_MS)
					expired.expect(viewTrace).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined())
})

describe("traceKept", () => {
	it("a run's trace expires with its UTC day, 30 days on", () => {
		const startedAt = Date.UTC(2026, 9, 1, 23)
		expect(traceKept(startedAt, Date.UTC(2026, 9, 30, 23, 59))).toBe(true)
		expect(traceKept(startedAt, Date.UTC(2026, 9, 31))).toBe(false)
	})
})
