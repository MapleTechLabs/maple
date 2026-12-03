// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// `/traces` drawn: Reload keeps the shown rows on screen, busy and as they were, until the new
// answer lands. The page hands the rows to its table; the table draws them.
import { Component } from "@effect/ui"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator, Scene } from "@effect/ui/testing"
import { Array as Arr, Effect, Schema, type Scope } from "effect"
import { assert, describe, expect, it } from "vitest"
import { RefreshTraces } from "../../queries/traces"
import { FIXTURE_FACETS, FIXTURE_NOW, FIXTURE_PAGE, FIXTURE_WINDOW, tracesListFixtureProps } from "./fixtures"
import { ReadRememberedFilterSections } from "@maple/views/kit/filters/FilterSections"
import { TrackPeekClicks, TracesTable, TracesTableProps, VirtualizeTraces } from "./traces-table"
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
