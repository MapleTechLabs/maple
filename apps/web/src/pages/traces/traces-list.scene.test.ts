// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// `/traces` drawn: Reload keeps the shown rows on screen, busy and as they were, until the new
// answer lands. The page hands the rows to its table; the table draws them.
import { Component } from "effect/ui"
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator, Scene } from "effect/ui/testing"
import { Array as Arr, Effect, Schema, type Scope } from "effect"
import { assert, describe, expect, it } from "vitest"
import { RefreshTraces } from "../../queries/traces"
import {
	FIXTURE_FACETS,
	FIXTURE_NOW,
	FIXTURE_PAGE,
	FIXTURE_WINDOW,
	fixtureRow,
	tracesListFixtureProps,
} from "./fixtures"
import { ReadRememberedFilterSections } from "@maple/views/kit/filters/FilterSections"
import {
	ROOTLESS_HINT,
	TrackPeekClicks,
	TracesTable,
	TracesTableEvents,
	TracesTableProps,
	VirtualizeTraces,
} from "./traces-table"
import { CompleteReloadSpin, TracesListMessage, TracesListPageNoDeps } from "./TracesListPage"

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const ROW_HEIGHT = 44
const FIVE_MINUTES = 5 * 60_000
const LATER_WINDOW = { startTime: "2026-10-01 00:05:00", endTime: "2026-10-01 12:05:00" }

/** What the page hands its table. */
const tableOf = (s: { readonly view: Parameters<typeof Scene.children>[0] }): TracesTableProps =>
	Schema.decodeUnknownSync(TracesTableProps)(Scene.children(s.view, TracesTable)[0]?.props)

/** The trace rows' text. */
const rowTexts = (s: HtmlScene.Steps<typeof TracesTable>): ReadonlyArray<string> =>
	Arr.map(s.all(Locator.attr("data-index")), (row) => Locator.textOf(row))

const WINDOW = Arr.map(FIXTURE_PAGE.rows, (_, index) => ({
	index,
	start: index * ROW_HEIGHT,
	end: (index + 1) * ROW_HEIGHT,
}))

describe("traces list reload", () => {
	it("Reload keeps the rows as they were, busy, until the new answer replaces them", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(TracesListPageNoDeps, tracesListFixtureProps({}))
					s.resolve(ReadRememberedFilterSections, {}).keepPending("presence")
					s.loaded("window", { window: FIXTURE_WINDOW, nowMs: FIXTURE_NOW })
					s.loaded("facets", FIXTURE_FACETS).loaded("list", [FIXTURE_PAGE])
					const before = tableOf(s)
					assert.lengthOf(before.rows, FIXTURE_PAGE.rows.length)
					assert.isFalse(before.isWaiting)

					s.click(HtmlLocator.role("button", { name: "Reload" }))
					s.expectExact(RefreshTraces, CompleteReloadSpin)
					s.resolve(RefreshTraces, Component.noop)
					// The window moves five minutes on before the new answer is in.
					s.loaded("window", { window: LATER_WINDOW, nowMs: FIXTURE_NOW + FIVE_MINUTES })
					// The kept rows stay, busy, read against the time they were answered at.
					const kept = tableOf(s)
					assert.isTrue(kept.isWaiting)
					assert.deepStrictEqual(kept.rows, before.rows)
					assert.strictEqual(kept.nowMs, FIXTURE_NOW)

					// The new answer lands: its rows are read against the new window.
					s.loaded("facets", FIXTURE_FACETS).loaded("list", [FIXTURE_PAGE])
					const fresh = tableOf(s)
					assert.isFalse(fresh.isWaiting)
					assert.strictEqual(fresh.nowMs, FIXTURE_NOW + FIVE_MINUTES)
					s.resolve(CompleteReloadSpin, TracesListMessage.CompletedReloadSpin({ version: 1 }))
				}),
			),
		).resolves.toBeUndefined())

	it("the table keeps its drawn rows when it turns busy, reusing every one", () =>
		expect(
			run(
				Effect.gen(function* () {
					const props: TracesTableProps = {
						rows: FIXTURE_PAGE.rows,
						search: {},
						timeZone: "UTC",
						nowMs: FIXTURE_NOW,
						focusedIndex: null,
						activeIndex: null,
						isMobile: false,
						isWaiting: false,
						isFetchingMore: false,
						isNextFailed: false,
						isCapped: false,
						hasMore: false,
						hiddenCount: 0,
						initialWindow: WINDOW,
					}
					const s = yield* HtmlScene.make(TracesTable, props)
					s.expectMount(VirtualizeTraces()).expectMount(TrackPeekClicks())
					const shown = rowTexts(s)
					assert.lengthOf(shown, FIXTURE_PAGE.rows.length)
					s.props((current) => ({ ...current, isWaiting: true }))
					s.expect(Locator.attr("aria-busy", "true")).toExist()
					assert.deepStrictEqual(rowTexts(s), shown)
					s.expectLazyReused()
				}),
			),
		).resolves.toBeUndefined())
})

const tableProps = (
	rows: TracesTableProps["rows"],
	search: TracesTableProps["search"],
): TracesTableProps => ({
	rows,
	search,
	timeZone: "UTC",
	nowMs: FIXTURE_NOW,
	focusedIndex: null,
	activeIndex: null,
	isMobile: false,
	isWaiting: false,
	isFetchingMore: false,
	isNextFailed: false,
	isCapped: false,
	hasMore: false,
	hiddenCount: 0,
	initialWindow: Arr.take(WINDOW, rows.length),
})

describe("traces table: span count and the root marker", () => {
	it("only a trace with no stored root carries the marker, with the reason as its tooltip", () =>
		expect(
			run(
				Effect.gen(function* () {
					const rows = [fixtureRow(1), fixtureRow(2, { rootless: true }), fixtureRow(3)]
					const s = yield* HtmlScene.make(TracesTable, tableProps(rows, {}))
					s.expectMount(VirtualizeTraces()).expectMount(TrackPeekClicks())
					const marks = s.all(Locator.attr("title", ROOTLESS_HINT))
					assert.deepStrictEqual(Arr.map(marks, Locator.textOf), ["no root"])
					const texts = rowTexts(s)
					assert.notInclude(texts[0] ?? "", "no root")
					assert.include(texts[1] ?? "", "no root")
					// The count stays beside the marker: a rootless trace still has spans.
					assert.include(texts[1] ?? "", String(rows[1]?.spanCount))
				}),
			),
		).resolves.toBeUndefined())

	it("the Spans header sorts the list of traces", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(TracesTable, tableProps(FIXTURE_PAGE.rows, {}))
					s.expectMount(VirtualizeTraces()).expectMount(TrackPeekClicks())
					s.click(HtmlLocator.role("button", { name: "Spans" }))
					s.emitted(TracesTableEvents.ClickedSort({ key: "spanCount" }))
				}),
			),
		).resolves.toBeUndefined())

	it("the per-span list has no trace to count, so its Spans header is not a button", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(
						TracesTable,
						tableProps(FIXTURE_PAGE.rows, { rootOnly: false }),
					)
					s.expectMount(VirtualizeTraces()).expectMount(TrackPeekClicks())
					assert.lengthOf(s.all(HtmlLocator.role("button", { name: "Spans" })), 0)
					s.expect(HtmlLocator.role("button", { name: "Duration" })).toExist()
				}),
			),
		).resolves.toBeUndefined())
})

describe("traces table: model, tokens and cost of GenAI traces", () => {
	const headers = (s: HtmlScene.Steps<typeof TracesTable>): ReadonlyArray<string> =>
		Arr.map(s.all(HtmlLocator.role("columnheader")), (head) => Locator.textOf(head))
	const genAi = {
		models: ["claude-sonnet-4-5"],
		llmCalls: 3,
		inputTokens: 4120,
		outputTokens: 386,
		totalTokens: 21_506,
		cost: 0.0412,
	}

	it("a list with no GenAI trace keeps the columns it had", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(TracesTable, tableProps(FIXTURE_PAGE.rows, {}))
					s.expectMount(VirtualizeTraces()).expectMount(TrackPeekClicks())
					assert.deepStrictEqual(headers(s), [
						"Trace ID",
						"Root span",
						"Services",
						"Spans",
						"Duration",
						"Status",
					])
				}),
			),
		).resolves.toBeUndefined())

	it("one GenAI trace adds Model, with its tokens, and Cost: filled on that row, empty on the others", () =>
		expect(
			run(
				Effect.gen(function* () {
					const rows = [
						fixtureRow(1),
						fixtureRow(2, { genAi }),
						fixtureRow(3, {
							genAi: { ...genAi, models: ["gpt-4.1-mini", "claude-haiku-4-5"], cost: 0 },
						}),
					]
					const s = yield* HtmlScene.make(TracesTable, tableProps(rows, {}))
					s.expectMount(VirtualizeTraces()).expectMount(TrackPeekClicks())
					assert.deepStrictEqual(headers(s), [
						"Trace ID",
						"Root span",
						"Services",
						"Spans",
						"Duration",
						"Model",
						"Cost",
						"Status",
					])
					const texts = rowTexts(s)
					assert.notInclude(texts[0] ?? "", "claude")
					assert.include(texts[1] ?? "", "claude-sonnet-4-5")
					assert.include(texts[1] ?? "", "$0.04")
					assert.include(texts[1] ?? "", "tok")
					assert.notInclude(texts[0] ?? "", "tok")
					// Several models read as a count, and a trace no one priced shows no cost.
					assert.include(texts[2] ?? "", "2 models")
					assert.notInclude(texts[2] ?? "", "$")
					s.expect(Locator.attr("title", "gpt-4.1-mini, claude-haiku-4-5")).toExist()
					assert.lengthOf(
						s.all(
							Locator.attr(
								"title",
								"4,120 input and 386 output tokens, 21,506 with cache and reasoning",
							),
						),
						2,
					)
				}),
			),
		).resolves.toBeUndefined())
})
