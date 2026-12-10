// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// One tile's own behaviour, ported from the Foldkit refresh and view scene tests.
import { HtmlScene } from "effect/ui/html/testing"
import { Locator, Story } from "effect/ui/testing"
import { Array as Arr, Effect, Option, type Scope } from "effect"
import { AsyncResult } from "effect/reactivity"
import { assert, describe, it } from "vitest"
import { BOARD, RESPONSES, VIEW_NOW } from "../view-states"
import { Menu, MenuEvents } from "@maple/views/kit/Menu"
import { ViewTile, type ViewTileProps } from "./ViewTile"

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))
/** Runs a scene: its `expect` steps are the assertions. */
const expectSteps = run

const [STAT] = BOARD.widgets

const requestGate = (key: string): ViewTileProps["gate"] => ({
	_tag: "Request",
	request: { key, shape: "stat", endpoint: "errors_summary", params: { startTime: key } },
})

const tileProps = (gate: ViewTileProps["gate"], generation = 0): ViewTileProps => ({
	widget: STAT!,
	gate,
	sparkGate: null,
	generation,
	isEdit: false,
	grants: [],
	sections: [],
	isSharesLoaded: false,
	nowMs: VIEW_NOW,
	timeZone: "UTC",
	themeColors: null,
	chartRuntime: { _tag: "Ready" },
	variables: {},
	isMenuInitiallyOpen: false,
})

describe("dashboard view tile: reload", () => {
	it("a new window keeps showing the last answer while its read runs", () =>
		run(
			Effect.gen(function* () {
				const s = yield* Story.make(ViewTile, tileProps(requestGate("w1")))
				s.loaded("data", RESPONSES["total-errors"])
				s.props(tileProps(requestGate("w2")))
				const shown = s.queries.data
				assert.isTrue(AsyncResult.isSuccess(shown), `still shows the last answer, got ${shown._tag}`)
				assert.isTrue(shown.waiting, "and reads the new window meanwhile")
				s.loaded("data", { data: [{ totalErrors: 9, errorRate: 0.1 }] })
			}),
		))

	it("a Reload on the same window reads it again, still showing the last answer", () =>
		run(
			Effect.gen(function* () {
				const s = yield* Story.make(ViewTile, tileProps(requestGate("w1")))
				s.loaded("data", RESPONSES["total-errors"])
				s.props(tileProps(requestGate("w1"), 1))
				assert.deepInclude(
					Option.getOrUndefined(Arr.findFirst(s.queryInfo, (info) => info.name === "data"))?.args,
					{ generation: 1 },
				)
				const shown = s.queries.data
				assert.isTrue(AsyncResult.isSuccess(shown) && shown.waiting)
				s.loaded("data", RESPONSES["total-errors"])
			}),
		))
})

describe("dashboard view tile: re-plans", () => {
	const panel = Locator.attr("data-slot", "card-panel")

	it("a re-plan under the answered key (a resize within the chart's bucket) reads nothing new", () =>
		run(
			Effect.gen(function* () {
				const s = yield* Story.make(ViewTile, tileProps(requestGate("w1")))
				s.loaded("data", RESPONSES["total-errors"])
				const wider = requestGate("w1")
				s.props(
					tileProps(
						wider?._tag === "Request"
							? {
									...wider,
									request: {
										...wider.request,
										params: { startTime: "w1", maxDataPoints: 700 },
									},
								}
							: wider,
					),
				)
				const args = Option.getOrUndefined(
					Arr.findFirst(s.queryInfo, (info) => info.name === "data"),
				)?.args
				assert.deepInclude(args, { params: { startTime: "w1" } })
				const shown = s.queries.data
				assert.isTrue(AsyncResult.isSuccess(shown) && !shown.waiting)
			}),
		))

	it("a tile whose query changed loads afresh instead of showing the old query's data", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* HtmlScene.make(ViewTile, tileProps(requestGate("w1")))
				s.loaded("data", RESPONSES["total-errors"])
				s.expect(panel).toHaveText(/^1\.3K/)
				// A new window of the same query keeps the answer on screen while it reads.
				s.props(tileProps(requestGate("w2")))
				s.expect(panel).toHaveText(/^1\.3K/)
				s.loaded("data", RESPONSES["total-errors"])
				// Another query (a new shape) draws its loading state, not the old query's number.
				s.props(
					tileProps({
						_tag: "Request",
						request: { key: "q2", shape: "other", endpoint: "errors_by_type", params: {} },
					}),
				)
				s.expect(panel).toHaveText("")
				s.keepPending("data")
			}),
		))
})

describe("dashboard view tile: menu", () => {
	const action = Locator.attr("data-slot", "card-action")
	/** The bare `opacity-100` that pins the header, not the hover and focus variants. */
	const PINNED = /(^|\s)opacity-100(\s|$)/
	const UNPINNED = /^(?!.*(^|\s)opacity-100(\s|$))/

	it("the header stays visible while the menu is open, not only when it starts open", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* HtmlScene.make(ViewTile, {
					...tileProps(requestGate("w1")),
					isSharesLoaded: true,
					grants: ["dashboards:share"],
				})
				s.keepPending("data")
				s.expect(action).toHaveAttribute("class", UNPINNED)
				s.childEmit(Menu, "widget-menu-total-errors", MenuEvents.ChangedOpen({ open: true }))
					.expect(action)
					.toHaveAttribute("class", PINNED)
					.childEmit(Menu, "widget-menu-total-errors", MenuEvents.ChangedOpen({ open: false }))
					.expect(action)
					.toHaveAttribute("class", UNPINNED)
			}),
		))

	it("expanded tiles suffix their menu id so DOM ids never collide with the board tile", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* HtmlScene.make(ViewTile, {
					...tileProps(requestGate("w1")),
					isSharesLoaded: true,
					grants: ["dashboards:share"],
					isExpanded: true,
				})
				s.keepPending("data")
				s.childEmit(Menu, "widget-menu-total-errors-expanded", MenuEvents.ChangedOpen({ open: true }))
					.expect(action)
					.toHaveAttribute("class", PINNED)
			}),
		))
})
