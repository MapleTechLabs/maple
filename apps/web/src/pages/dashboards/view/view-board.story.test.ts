// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The board's entry, tile planning and its time range and refresh picks, ported from the Foldkit
// view scene tests. A tile reads its plan's request at the plan's generation.
import { DashboardDocument } from "@maple/domain/http"
import { Component } from "effect/ui"
import { Story } from "effect/ui/testing"
import { Array as Arr, Effect, Option, Result, Schema, type Scope } from "effect"
import { AsyncResult } from "effect/reactivity"
import { assert, describe, it } from "vitest"
import { Navigate, ShowToast } from "../../../app-requests"
import { BOARD, EDITOR, RESPONSES, VIEW_NOW } from "../view-states"
import { boardOf, writeGateOf } from "./def"
import { viewFixtureProps } from "./fixtures"
import { CompleteViewReloadSpin, ReadViewClock, ViewMessage } from "./messages"
import { planContextOf, slotOf, tilePlanOf, timeRangeOf } from "./plan"
import { ViewPageNoDeps } from "./ViewPage"
import { ViewTile, type ViewTileProps } from "./ViewTile"
import { SaveBoardRefreshInterval, SaveBoardTimeRange } from "./writes"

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

/** What the tile reads now, as its child would be handed it. */
const planOf = ({ s, document }: Scene, widgetId: string) => {
	const widget = Option.getOrUndefined(Arr.findFirst(document.widgets, (w) => w.id === widgetId))
	assert.isDefined(widget)
	const props = s.current.props
	const isEditing = writeGateOf(props, s.model, s.queries).isEditing
	const ctx = planContextOf(
		props,
		s.model,
		document,
		timeRangeOf(props, document, isEditing),
		s.model.variableOptions,
	)
	return tilePlanOf(ctx, s.model, slotOf(s.model, widgetId), widget)
}

const paramsOf = (scene: Scene, widgetId: string) => {
	const gate = planOf(scene, widgetId).gate
	return gate?._tag === "Request" ? gate.request.params : {}
}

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

	it("a missing row is the not-found state", () =>
		run(
			Effect.gen(function* () {
				const s = yield* Story.make(ViewPageNoDeps, viewFixtureProps("org_story"))
				s.resolve(ReadViewClock, ViewMessage.ReadClock({ nowMs: VIEW_NOW }))
				s.loaded("grants", EDITOR)
				s.keepPending("themeColors").keepPending("chartRuntime").keepPending("shares")
				s.loaded("board", { _tag: "Missing" })
				assert.strictEqual(boardOf(s.model, s.queries)._tag, "Missing")
			}),
		))

	it("tiles ask for nothing until revealed, and tiles sharing a request read the same args", () =>
		run(
			Effect.gen(function* () {
				const scene = yield* entered()
				assert.strictEqual(planOf(scene, "total-errors").gate, null)
				scene.s.send(ViewMessage.RevealedTile({ widgetId: "total-errors" }))
				assert.strictEqual(planOf(scene, "total-errors").gate?._tag, "Request")
				assert.strictEqual(planOf(scene, "error-rate").gate, null)
				scene.s.send(ViewMessage.RevealedTile({ widgetId: "error-rate" }))
				assert.deepStrictEqual(planOf(scene, "error-rate"), planOf(scene, "total-errors"))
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

	it("a stat and its sparkline are planned in one pass, and an auto-refresh moves both", () =>
		run(
			Effect.gen(function* () {
				const scene = yield* entered({}, SPARK_BOARD)
				scene.s.send(ViewMessage.RevealedTile({ widgetId: "total-errors" }))
				const first = planOf(scene, "total-errors")
				assert.strictEqual(first.gate?._tag, "Request")
				assert.strictEqual(first.sparkGate?._tag, "Request")
				scene.s
					.send(ViewMessage.TickedAutoRefresh())
					.expectExact(ReadViewClock, CompleteViewReloadSpin)
				scene.s.resolve(ReadViewClock, ViewMessage.ReadClock({ nowMs: VIEW_NOW + 60_000 }))
				scene.s.resolve(CompleteViewReloadSpin, ViewMessage.CompletedReloadSpin({ version: 1 }))
				const next = planOf(scene, "total-errors")
				// A tick reads only what moved: the window did, so both keys move; no Reload generation.
				assert.strictEqual(next.generation, 0)
				const keyOf = (gate: typeof next.sparkGate) =>
					gate?._tag === "Request" ? gate.request.key : null
				assert.notStrictEqual(keyOf(next.sparkGate), keyOf(first.sparkGate))
			}),
		))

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
			}),
		))
})

const spanMsOf = (params: Readonly<Record<string, unknown>>) =>
	Date.parse(`${String(params["endTime"])}Z`) - Date.parse(`${String(params["startTime"])}Z`)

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
	it("a viewer's pick goes to their URL, not the board, and plans on a fresh clock", () =>
		run(
			Effect.gen(function* () {
				const scene = yield* entered()
				scene.s.send(pickPreset("1h")).expectExact(Navigate, ReadViewClock)
				assert.deepStrictEqual(navigated(scene), {
					url: "/dashboards/dash_platform?range=1h",
					isReplace: true,
				})
				scene.s.resolve(ReadViewClock, ViewMessage.ReadClock({ nowMs: VIEW_NOW + 7_200_000 }))
				assert.strictEqual(scene.s.model.nowMs, VIEW_NOW + 7_200_000)
				assert.strictEqual(scene.s.model.clockRead, "Navigation")
			}),
		))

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

	it("an edit session's pick is saved as the board's range, and the URL keeps none", () =>
		run(
			Effect.gen(function* () {
				const scene = yield* entered({ mode: "edit" })
				scene.s.send(pickPreset("1h")).expectExact(SaveBoardTimeRange)
				assert.deepInclude(scene.s.pending[0]?.command.args, {
					timeRange: { type: "relative", value: "1h" },
				})
				scene.s.resolve(
					SaveBoardTimeRange,
					ViewMessage.CompletedWrite({ result: Result.succeed("Synced") }),
				)
			}),
		))

	it("an edit session works on the board's range, not a viewer's URL pick", () =>
		run(
			Effect.gen(function* () {
				const scene = yield* entered({ mode: "edit", range: "7d" })
				scene.s.send(ViewMessage.RevealedTile({ widgetId: "total-errors" }))
				assert.strictEqual(spanMsOf(paramsOf(scene, "total-errors")), 6 * 3_600_000)
			}),
		))

	it("the URL's range wins over the board's, and a range it cannot read falls back to the board's", () =>
		run(
			Effect.gen(function* () {
				const scene = yield* entered({ range: "15m" })
				scene.s.send(ViewMessage.RevealedTile({ widgetId: "total-errors" }))
				assert.strictEqual(spanMsOf(paramsOf(scene, "total-errors")), 15 * 60_000)
				withSearch(scene, { range: "soon", from: 7 })
				scene.s.expectNone()
				assert.strictEqual(spanMsOf(paramsOf(scene, "total-errors")), 6 * 3_600_000)
			}),
		))

	it("an auto-refresh pick rides in the URL, and in edit mode also becomes the board's default", () =>
		run(
			Effect.gen(function* () {
				const viewing = yield* entered()
				viewing.s.send(ViewMessage.PickedRefreshInterval({ seconds: 30 })).expectExact(Navigate)
				assert.deepStrictEqual(navigated(viewing), {
					url: "/dashboards/dash_platform?refresh=30",
					isReplace: true,
				})
				const editing = yield* entered({ mode: "edit" })
				editing.s
					.send(ViewMessage.PickedRefreshInterval({ seconds: 30 }))
					.expectExact(SaveBoardRefreshInterval, Navigate)
				editing.s.resolve(
					SaveBoardRefreshInterval,
					ViewMessage.CompletedWrite({ result: Result.succeed("Synced") }),
				)
				assert.deepStrictEqual(navigated(editing), {
					url: "/dashboards/dash_platform?mode=edit&refresh=30",
					isReplace: true,
				})
			}),
		))
})

describe("dashboard view: write sync", () => {
	it("a write that saved but never synced back says so, and keeps editing on", () =>
		run(
			Effect.gen(function* () {
				const { s } = yield* entered({ mode: "edit" })
				s.send(ViewMessage.CompletedWrite({ result: Result.succeed("Behind") })).expectExact(
					ShowToast,
				)
				assert.match(
					JSON.stringify(s.pending[0]?.command.args),
					/"title":"Saved, but this tab is behind"/,
				)
				s.resolve(ShowToast, Component.noop)
				assert.strictEqual(s.model.persistenceError, null)
				assert.isTrue(writeGateOf(s.current.props, s.model, s.queries).isEditing)
			}),
		))
})
