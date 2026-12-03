// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// `/traces` drawn: Reload keeps the shown rows on screen, busy and as they were, until the new
// answer lands.
import { Component } from "@effect/ui"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator } from "@effect/ui/testing"
import { Array as Arr, Effect, type Scope } from "effect"
import { assert, describe, expect, it } from "vitest"
import { RefreshTraces } from "../../queries/traces"
import { FIXTURE_FACETS, FIXTURE_NOW, FIXTURE_PAGE, FIXTURE_WINDOW, tracesListFixtureProps } from "./fixtures"
import { TrackPeekClicks, VirtualizeTraces } from "./traces-table"
import {
	CompleteReloadSpin,
	initialTracesListModel,
	TracesListMessage,
	TracesListPageNoDeps,
} from "./TracesListPage"

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const ROW_HEIGHT = 44
const FIVE_MINUTES = 5 * 60_000
const LATER_WINDOW = { startTime: "2026-10-01 00:05:00", endTime: "2026-10-01 12:05:00" }

type Scene = HtmlScene.Steps<typeof TracesListPageNoDeps>

/** The trace rows' text. */
const rowTexts = (s: Scene): ReadonlyArray<string> =>
	Arr.map(s.all(Locator.attr("data-index")), (row) => Locator.textOf(row))

describe("traces list reload", () => {
	it("Reload keeps the drawn rows as they were, busy, until the new answer redraws them", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(TracesListPageNoDeps, tracesListFixtureProps({}))
					// The virtualizer's window, as its Mount reports it: every fixture row.
					s.given({
						...initialTracesListModel({}),
						virtualRows: Arr.map(FIXTURE_PAGE.rows, (_, index) => ({
							index,
							start: index * ROW_HEIGHT,
							end: (index + 1) * ROW_HEIGHT,
						})),
						totalSize: FIXTURE_PAGE.rows.length * ROW_HEIGHT,
					})
					s.keepPending("presence")
					s.loaded("window", { window: FIXTURE_WINDOW, nowMs: FIXTURE_NOW })
					s.loaded("facets", FIXTURE_FACETS).loaded("list", [FIXTURE_PAGE])
					s.expectMount(VirtualizeTraces()).expectMount(TrackPeekClicks())
					const shown = rowTexts(s)
					assert.lengthOf(shown, FIXTURE_PAGE.rows.length)

					s.click(HtmlLocator.role("button", { name: "Reload" }))
					s.expectExact(RefreshTraces, CompleteReloadSpin)
					s.resolve(RefreshTraces, Component.noop)
					// The window moves five minutes on before the new answer is in.
					s.loaded("window", { window: LATER_WINDOW, nowMs: FIXTURE_NOW + FIVE_MINUTES })
					// The kept rows stay, busy, read against the time they were answered at, and a
					// repeat render reuses every one of them.
					s.expect(Locator.attr("aria-busy", "true")).toExist()
					assert.deepStrictEqual(rowTexts(s), shown)
					s.expectLazyReused()

					// The new answer lands: its rows are read against the new window.
					s.loaded("facets", FIXTURE_FACETS).loaded("list", [FIXTURE_PAGE])
					assert.notDeepEqual(rowTexts(s), shown)
					s.resolve(CompleteReloadSpin, TracesListMessage.CompletedReloadSpin({ version: 1 }))
				}),
			),
		).resolves.toBeUndefined())
})
