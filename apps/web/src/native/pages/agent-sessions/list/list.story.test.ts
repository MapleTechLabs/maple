// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The sessions list's reads, paging, filters and row clicks, as the Foldkit `list.scene` test checked them.
import { Component } from "@effect/ui"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator, Story } from "@effect/ui/testing"
import type { AiEvaluatorSummary } from "@maple/domain/http"
import { ReadRememberedFilterSections } from "@maple/views/kit/filters/FilterSections"
import { Array as Arr, Effect, Option, Schema, type Scope } from "effect"
import { assert, describe, expect, it } from "vitest"
import { Navigate } from "../../../app-requests"
import { RefreshAgentSessions } from "../Parts"
import { listFixtureProps } from "./fixture-answers"
import { initialListModel, ListPageNoDeps } from "./ListPage"
import { VirtualizeSessionRows, WatchRowClicks, WatchTablePaint } from "./ListTable"
import { toolsTotalsOf } from "../tools/states"
import {
	CompleteSessionsReloadSpin,
	DebounceSessionsRange,
	ListMessage as Msg,
	type Search,
} from "./messages"
import {
	FULL_PAGE,
	LIST_FACETS,
	LIST_NOW,
	LIST_ROWS,
	LIST_TAB_WINDOW,
	LIST_WINDOW,
	NO_TRACES,
	TAB_SELECTION,
	TRACES_ABSENT,
} from "./states"

const NONE = { buckets: [], p50: 0, p95: 0 }
const NO_DISTRIBUTIONS = { durationMs: NONE, cost: NONE, totalTokens: NONE, llmCalls: NONE, toolCalls: NONE }

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))
const WINDOW = { window: LIST_WINDOW, tabWindow: LIST_TAB_WINDOW, nowMs: LIST_NOW }
const ROW = Option.getOrThrow(Arr.head(LIST_ROWS))
const page = (rows: typeof LIST_ROWS) => ({ data: rows, ranked: rows.length })

const props = (search: Search, isOutsideEvals = false) =>
	listFixtureProps({ search, isOutsideEvals }, "org_story")

const QueryArgs = Schema.UndefinedOr(Schema.Record(Schema.String, Schema.Unknown))
const argsOf = (
	s: { readonly queryInfo: ReadonlyArray<{ readonly name: string; readonly args: unknown }> },
	name: string,
) =>
	Schema.decodeUnknownSync(QueryArgs)(
		Option.getOrUndefined(Arr.findFirst(s.queryInfo, (info) => info.name === name))?.args,
	)

/** The pending navigation's URL, resolved. */
const navigated = (s: Story.Steps<typeof ListPageNoDeps> | HtmlScene.Steps<typeof ListPageNoDeps>) => {
	const args = Option.getOrUndefined(Arr.findFirst(s.pending, (r) => r.command.name === Navigate.key))
		?.command.args
	s.resolve(Navigate, Component.noop)
	return typeof args === "object" && args !== null && "url" in args ? String(args.url) : ""
}

const READS = ["facets", "distributions", "tabTotals", "tabBreakdowns"] as const

/** The page entered on `search`, its window resolved; every read after it stays out. */
const entered = (search: Search, isOutsideEvals = false) =>
	Effect.gen(function* () {
		const s = yield* Story.make(ListPageNoDeps, props(search, isOutsideEvals))
		s.expectExact(ReadRememberedFilterSections).resolve(ReadRememberedFilterSections, {})
		s.keepPending("presence").loaded("window", WINDOW)
		Arr.forEach(READS, (name) => s.keepPending(name))
		s.keepPending("list")
		if (!isOutsideEvals) s.keepPending("evaluators")
		return s
	})

describe("agent sessions list reads", () => {
	it("the week's reads go out once the window resolves; the tab counts read the snapped week", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* entered({})
					assert.deepInclude(argsOf(s, "list"), { orgId: "org_story", window: LIST_WINDOW })
					assert.deepInclude(argsOf(s, "facets"), { orgId: "org_story", ...LIST_WINDOW })
					assert.deepInclude(argsOf(s, "distributions"), { orgId: "org_story", ...LIST_WINDOW })
					assert.deepInclude(argsOf(s, "evaluators"), { orgId: "org_story", ...LIST_WINDOW })
					assert.deepInclude(argsOf(s, "tabTotals")?.["selection"], LIST_TAB_WINDOW)
					assert.deepStrictEqual(argsOf(s, "tabTotals"), argsOf(s, "tabBreakdowns"))
				}),
			),
		).resolves.toBeUndefined())

	it("an llmEvals org reads the window's evaluators, and only it filters the list by one", () =>
		expect(
			run(
				Effect.gen(function* () {
					const search = { evaluator: "Context window", evaluatorVerdict: "pass" } as const
					const inside = yield* entered(search)
					assert.deepInclude(argsOf(inside, "list")?.["search"], search)
					const outside = yield* entered(search, true)
					assert.isUndefined(argsOf(outside, "evaluators"))
					assert.isUndefined(
						Schema.decodeUnknownSync(QueryArgs)(argsOf(outside, "list")?.["search"])?.[
							"evaluator"
						],
					)
				}),
			),
		).resolves.toBeUndefined())

	it("the painted rows ask for their details, a page at a time, once the table is on screen", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* entered({})
					s.loaded("list", [page([ROW])])
					s.keepPending("rowModels")
					assert.isUndefined(argsOf(s, "details"))
					s.send(Msg.PaintedTable())
					assert.deepStrictEqual(argsOf(s, "details")?.["pages"], [
						[{ sessionId: ROW.sessionId, startTime: ROW.startTime, endTime: ROW.endTime }],
					])
					s.keepPending("details")
				}),
			),
		).resolves.toBeUndefined())

	it("a full page pages on reaching the end, once; a short page has no next", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* entered({})
					s.loaded("list", [page(FULL_PAGE)])
					s.keepPending("rowModels")
					s.send(Msg.ReachedListEnd())
					assert.deepStrictEqual(s.loadingMore, ["list"])
					s.keepPending("list").send(Msg.ReachedListEnd())
					assert.deepStrictEqual(s.loadingMore, ["list"])
					s.loadedMore("list", page([ROW]))
					s.send(Msg.ReachedListEnd())
					assert.deepStrictEqual(s.loadingMore, [])
				}),
			),
		).resolves.toBeUndefined())

	it("Reload re-reads the window up to now, refreshes the reads and spins until its own version", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* entered({})
					s.send(Msg.ClickedReload()).expectExact(RefreshAgentSessions, CompleteSessionsReloadSpin)
					s.resolve(RefreshAgentSessions, Component.noop)
					assert.deepInclude(argsOf(s, "window"), { refreshVersion: 1 })
					s.keepPending("window")
					assert.isTrue(s.model.isReloading)
					s.resolve(CompleteSessionsReloadSpin, Msg.CompletedReloadSpin({ version: 1 }))
					assert.isFalse(s.model.isReloading)
				}),
			),
		).resolves.toBeUndefined())
})

describe("agent sessions list edits", () => {
	it("the errors switch, a sort and a cleared filter write the URL", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* entered({ hasErrors: true, sortBy: "cost", sortDir: "asc" })
					s.send(Msg.ToggledErrorsOnly())
					assert.strictEqual(navigated(s), "/agent-sessions?sortBy=cost&sortDir=asc")
					s.send(Msg.ClickedSort({ key: "cost" }))
					assert.strictEqual(
						navigated(s),
						"/agent-sessions?hasErrors=true&sortBy=cost&sortDir=desc",
					)
					s.send(Msg.ClickedClearFilters())
					assert.strictEqual(navigated(s), "/agent-sessions?sortBy=cost&sortDir=asc")
				}),
			),
		).resolves.toBeUndefined())

	it("a range typed past its debounce commits, reversed bounds swapped", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* entered({})
					s.send(Msg.ChangedRangeDraft({ range: "cost", min: "0.5", max: "0.1" }))
					s.resolve(DebounceSessionsRange, Msg.ElapsedRangeDebounce({ range: "cost", version: 1 }))
					assert.strictEqual(navigated(s), "/agent-sessions?costMin=0.1&costMax=0.5")
				}),
			),
		).resolves.toBeUndefined())

	it("an evaluator's verdict ticked writes the filter, and ticking it again clears it", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* entered({})
					s.send(Msg.ToggledEvaluation({ key: "fail:Context window" }))
					assert.strictEqual(
						navigated(s),
						"/agent-sessions?evaluator=Context+window&evaluatorVerdict=fail",
					)
					const selected = yield* entered({ evaluator: "Context window", evaluatorVerdict: "fail" })
					selected.send(Msg.ToggledEvaluation({ key: "fail:Context window" }))
					assert.strictEqual(navigated(selected), "/agent-sessions")
				}),
			),
		).resolves.toBeUndefined())

	it("a row's click opens its session through the URL", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* entered({})
					s.send(Msg.ClickedSessionRow({ url: "/agent-sessions/conv_a" }))
					assert.strictEqual(navigated(s), "/agent-sessions/conv_a")
				}),
			),
		).resolves.toBeUndefined())
})

const EVALUATOR: AiEvaluatorSummary = {
	name: "Context window",
	scoreCount: 5,
	passCount: 2,
	failCount: 3,
	filterablePassCount: 2,
	filterableFailCount: 3,
	valueCount: 0,
	avgValue: 0,
	errorCount: 0,
	traceCount: 5,
	sources: [],
	annotatorKinds: [],
	lastSeen: "2026-10-01 07:00:00.000000000",
}

/** The page drawn on loaded reads: one row, the fixture rail, an evaluator with both verdicts. */
const shown = (search: Search, rows: typeof LIST_ROWS, presence = NO_TRACES, isOutsideEvals = false) =>
	Effect.gen(function* () {
		const s = yield* HtmlScene.make(ListPageNoDeps, props(search, isOutsideEvals))
		const reads = {
			window: WINDOW,
			list: [page(rows)],
			facets: LIST_FACETS,
			// No buckets, so the rail draws no histograms (each would start its pointer Mount).
			distributions: NO_DISTRIBUTIONS,
			tabTotals: toolsTotalsOf(TAB_SELECTION),
			tabBreakdowns: { tools: [] },
			presence,
			railModels: [],
			rowModels: [],
		}
		s.given(initialListModel(search), isOutsideEvals ? reads : { ...reads, evaluators: [EVALUATOR] })
		// The table's paint, row clicks and virtualizer run while it is on screen.
		if (rows.length > 0)
			s.expectMount(WatchTablePaint())
				.expectMount(WatchRowClicks())
				.expectMount(VirtualizeSessionRows())
		return s
	})

describe("agent sessions list view", () => {
	it("rows render and a column head sorts through the URL", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* shown({}, [ROW])
					s.expect(HtmlLocator.role("table", { name: "Agent sessions" })).toExist()
					s.expect(Locator.text("slack-triage")).toExist()
					s.click(HtmlLocator.role("button", { name: "Duration" }))
					assert.strictEqual(navigated(s), "/agent-sessions?sortBy=durationMs&sortDir=desc")
				}),
			),
		).resolves.toBeUndefined())

	it("an agent ticked in the rail writes the agents filter", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* shown({}, [ROW])
					s.click(HtmlLocator.role("checkbox", { name: "slack-triage" }))
					assert.strictEqual(navigated(s), "/agent-sessions?agents=%5B%22slack-triage%22%5D")
				}),
			),
		).resolves.toBeUndefined())

	it("an evaluator's verdicts are options; ticking one writes the filter", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* shown({}, [ROW])
					s.expect(HtmlLocator.role("checkbox", { name: "Context window: pass" })).toExist()
					s.click(HtmlLocator.role("checkbox", { name: "Context window: fail" }))
					assert.strictEqual(
						navigated(s),
						"/agent-sessions?evaluator=Context+window&evaluatorVerdict=fail",
					)
				}),
			),
		).resolves.toBeUndefined())

	it("outside the rollout the rail has no evaluation section", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* shown({}, [ROW], NO_TRACES, true)
					s.expect(Locator.text("Evaluation score")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined())

	it("an org with no traces gets the on-ramp, never the 'No agent sessions found' copy", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* shown({}, [], TRACES_ABSENT)
					s.expect(Locator.text("No agent sessions found")).toBeAbsent()
					s.expect(Locator.text("No agent sessions yet")).toExist()
					s.expect(HtmlLocator.role("link", { name: "Setup guide" })).toHaveAttribute(
						"href",
						"https://maple.dev/docs/agent-sessions/overview",
					)
				}),
			),
		).resolves.toBeUndefined())
})
