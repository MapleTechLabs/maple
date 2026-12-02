// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// One tile's own behaviour, ported from the Foldkit refresh and view scene tests.
import { HtmlScene } from "@effect/ui/html/testing"
import { Locator, Story } from "@effect/ui/testing"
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

	it("a tick on the same window reads it again, still showing the last answer", () =>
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
})
