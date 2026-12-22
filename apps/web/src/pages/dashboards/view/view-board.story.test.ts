// The board's entry, tile planning and its time range and refresh picks, ported from the Foldkit
// view scene tests. A tile reads its plan's request at the plan's generation.
import { DashboardDocument } from "@maple/domain/http"
import { Component } from "effect/ui"
import { Story } from "effect/ui/testing"
import { Array as Arr, Effect, Option, Result, Schema, type Scope } from "effect"
import { AsyncResult } from "effect/reactivity"
import { assert, describe, it } from "vitest"
import { Navigate } from "../../../app-requests"
import { BOARD, EDITOR, RESPONSES, VIEW_NOW } from "../view-states"
import { boardOf } from "./def"
import { viewFixtureProps } from "./fixtures"
import { CompleteViewReloadSpin, ReadViewClock, ViewMessage } from "./messages"
import { SaveBoardTimeRange } from "./writes"

import { ViewPageNoDeps } from "./ViewPage"
import { ViewTile, ViewTileEvents, ViewTileMessage, type ViewTileProps } from "./ViewTile"

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

type Search = { readonly mode?: "edit"; readonly [key: string]: unknown }

/** The view on `document`, its clock read at VIEW_NOW and the editor's grants answered. */
const entered = (search: Search = {}, document: DashboardDocument = BOARD) =>
	Effect.gen(function* () {
		const s = yield* Story.make(ViewPageNoDeps, viewFixtureProps("org_story", { search }))
		s.expectExact(ReadViewClock)
		s.resolve(ReadViewClock, ViewMessage.ReadClock({ nowMs: VIEW_NOW }))
		s.loaded("grants", EDITOR)
		s.keepPending("themeColors").keepPending("chartRuntime").keepPending("shares")
		s.loaded("board", { _tag: "Document", document })
		return { s, document }
	})

type Scene = Effect.Success<ReturnType<typeof entered>>

/** The pending Navigate's args, resolved. */
const navigated = ({ s }: Scene) => {
	const args = Option.getOrUndefined(
		Arr.findFirst(s.pending, (entry) => entry.command.name === Navigate.key),
	)?.command.args
	s.resolve(Navigate, Component.noop)
	return args
}

const pickPreset = (value: string) =>
	ViewMessage.PickedTimeRange({ patch: { startTime: undefined, endTime: undefined, timePreset: value } })

const withSearch = ({ s }: Scene, search: Search) => s.props(viewFixtureProps("org_story", { search }))

describe("dashboard view: entry and tiles", () => {
	it("entry reads the clock, the chart runtime, the viewer's grants and the shares", () =>
		run(
			Effect.gen(function* () {
				const s = yield* Story.make(ViewPageNoDeps, viewFixtureProps("org_story"))
				s.expectExact(ReadViewClock)
				const reading = Arr.filterMap(s.queryInfo, (info) =>
					info.args === undefined ? Result.failVoid : Result.succeed(info.name),
				)
				assert.includeMembers([...reading], ["chartRuntime", "grants", "shares", "board"])
				assert.strictEqual(boardOf(s.model, s.queries)._tag, "Loading")
				s.resolve(ReadViewClock, ViewMessage.ReadClock({ nowMs: VIEW_NOW }))
				s.loaded("grants", EDITOR)
				s.keepPending("themeColors").keepPending("chartRuntime").keepPending("shares")
				s.loaded("board", { _tag: "Document", document: BOARD })
				assert.strictEqual(boardOf(s.model, s.queries)._tag, "Ready")
			}),
		))

	const sparkline = { enabled: true, dataSource: { kind: "route", endpoint: "errors_by_type" } }
	const SPARK_BOARD = Schema.decodeUnknownSync(DashboardDocument)({
		...Schema.encodeSync(DashboardDocument)(BOARD),
		widgets: [
			{
				id: "total-errors",
				visualization: "stat",
				dataSource: {
					kind: "route",
					endpoint: "errors_summary",
					transform: { reduceToValue: { field: "totalErrors", aggregate: "first" } },
				},
				display: { title: "Total errors", unit: "number", sparkline },
				layout: { x: 0, y: 0, w: 3, h: 2 },
			},
		],
	})

	it("an auto-refresh keeps a stat's sparkline data on screen while it reads again", () =>
		run(
			Effect.gen(function* () {
				const widget = SPARK_BOARD.widgets[0]
				assert.isDefined(widget)
				const gate = (key: string): ViewTileProps["gate"] => ({
					_tag: "Request",
					request: {
						key,
						shape: "timeseries",
						endpoint: "errors_by_type",
						params: { startTime: key },
					},
				})
				const tile = (window: string, generation: number): ViewTileProps => ({
					orgId: "org_view",
					widget,
					gate: gate(`stat ${window}`),
					sparkGate: gate(`spark ${window}`),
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
				const s = yield* Story.make(ViewTile, tile("w1", 0))
				s.loaded("data", RESPONSES["total-errors"]).loaded("spark", { data: [] })
				s.props(tile("w2", 1))
				const spark = s.queries.spark
				assert.isTrue(AsyncResult.isSuccess(spark) && spark.waiting, `got ${spark._tag}`)
				const data = s.queries.data
				assert.isTrue(AsyncResult.isSuccess(data) && data.waiting, `got ${data._tag}`)
				s.loaded("data", RESPONSES["total-errors"]).loaded("spark", { data: [] })
				// A failed tile's "Try again" asks the page, whose Reload raises every tile's generation.
				s.send(ViewTileMessage.ClickedRetry()).emitted(ViewTileEvents.RequestedReload())
			}),
		))

	it("a reload raises the generation the tiles read at", () =>
		run(
			Effect.gen(function* () {
				const { s } = yield* entered()
				const before = s.model.reloadGeneration
				s.send(ViewMessage.ClickedReload())
				assert.strictEqual(s.model.reloadGeneration, before + 1)
				s.resolve(ReadViewClock, ViewMessage.ReadClock({ nowMs: VIEW_NOW }))
				s.resolve(CompleteViewReloadSpin, ViewMessage.CompletedReloadSpin({ version: 1 }))
			}),
		))
})

describe("dashboard view: a tile's exemplar", () => {
	it("opens the trace at the sampled span", () =>
		run(
			Effect.gen(function* () {
				const scene = yield* entered()
				scene.s
					.send(ViewMessage.ClickedExemplar({ traceId: "trace-1", spanId: "span-1" }))
					.expectExact(Navigate)
				assert.deepStrictEqual(navigated(scene), {
					url: "/traces/trace-1?spanId=span-1",
					isReplace: false,
				})
			}),
		))
})

describe("dashboard view: time range and refresh picks", () => {
	it("a viewer's pick of the board's own range still lands in their URL", () =>
		run(
			Effect.gen(function* () {
				const scene = yield* entered()
				scene.s.send(pickPreset("6h")).expectExact(Navigate, ReadViewClock)
				assert.deepStrictEqual(navigated(scene), {
					url: "/dashboards/dash_platform?range=6h",
					isReplace: true,
				})
				scene.s.resolve(ReadViewClock, ViewMessage.ReadClock({ nowMs: VIEW_NOW }))
				withSearch(scene, { range: "6h" })
				scene.s.send(pickPreset("6h")).expectNone()
			}),
		))

	it("a range picked while editing reads the clock again", () =>
		run(
			Effect.gen(function* () {
				const { s } = yield* entered({ mode: "edit" })
				s.send(pickPreset("30m")).expectExact(SaveBoardTimeRange, ReadViewClock)
				assert.strictEqual(s.model.clockRead, "Navigation")
				s.resolve(
					SaveBoardTimeRange,
					ViewMessage.CompletedWrite({ result: Result.succeed("Synced") }),
				)
				s.resolve(ReadViewClock, ViewMessage.ReadClock({ nowMs: VIEW_NOW }))
			}),
		))
})
