// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The board's refresh and narrowing, ported from the Foldkit refresh and narrow scene tests. A tile
// reads its plan's request at the plan's generation, so a "fetch" is a change of either.
import { DashboardDocument } from "@maple/domain/http"
import { makeRawSqlDataSource } from "@maple/widgets/dashboard"
import { Story } from "effect/ui/testing"
import { Array as Arr, Effect, Option, Schema, type Scope } from "effect"
import { assert, describe, it } from "vitest"
import { EDITOR, VIEW_NOW } from "../view-states"
import { writeGateOf } from "./def"
import { viewFixtureProps } from "./fixtures"
import { CompleteViewReloadSpin, ReadViewClock, ViewMessage } from "./messages"
import { planContextOf, slotOf, tilePlanOf, timeRangeOf } from "./plan"
import { ViewPageNoDeps } from "./ViewPage"

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const stat = (id: string, endpoint: string) => ({
	id,
	visualization: "stat",
	dataSource: {
		kind: "route",
		endpoint,
		transform: { reduceToValue: { field: "value", aggregate: "first" } },
	},
	display: { title: id, unit: "number" },
	layout: { x: 0, y: 0, w: 3, h: 2 },
})

const throughput = {
	id: "throughput",
	visualization: "chart",
	dataSource: {
		kind: "query",
		resultShape: "timeseries",
		queries: [
			{
				id: "q-throughput",
				name: "Throughput",
				dataSource: "traces",
				aggregation: "count",
				whereClause: "",
				addOns: { groupBy: false, having: false, orderBy: false, limit: false, legend: false },
				groupBy: [],
			},
		],
	},
	display: { title: "Throughput", chartId: "query-builder-area", unit: "number" },
	layout: { x: 3, y: 0, w: 6, h: 4 },
}

const sqlTile = (id: string, timeRange?: unknown) => ({
	id,
	visualization: "stat",
	dataSource: makeRawSqlDataSource({
		sql: `SELECT count() AS value, '${id}' AS tile FROM traces WHERE $__orgFilter AND $__timeFilter(Timestamp)`,
	}),
	display: { title: id, unit: "number" },
	layout: { x: 0, y: 0, w: 3, h: 2 },
	...Option.match(Option.fromUndefinedOr(timeRange), {
		onNone: () => undefined,
		onSome: (timeRange) => ({ timeRange }),
	}),
})

const logList = {
	id: "logs",
	visualization: "list",
	dataSource: { kind: "route", endpoint: "list_logs", params: { limit: 50 } },
	display: { title: "Recent logs" },
	layout: { x: 0, y: 0, w: 6, h: 6 },
}

const boardOf = (widgets: ReadonlyArray<unknown>, range = "6h") =>
	Schema.decodeUnknownSync(DashboardDocument)({
		id: "dash_platform",
		name: "Platform overview",
		timeRange: { type: "relative", value: range },
		widgets,
		createdAt: "2026-09-19T12:00:00.000Z",
		updatedAt: "2026-09-28T12:00:00.000Z",
		schemaVersion: 3,
	})

/** The view entered on `document` at VIEW_NOW, with each of `revealed` in view. */
const entered = (document: DashboardDocument, revealed: ReadonlyArray<string>) =>
	Effect.gen(function* () {
		const s = yield* Story.make(ViewPageNoDeps, viewFixtureProps("org_story"))
		s.resolve(ReadViewClock, ViewMessage.ReadClock({ nowMs: VIEW_NOW }))
		s.loaded("grants", EDITOR)
		s.keepPending("themeColors").keepPending("chartRuntime").keepPending("shares")
		s.loaded("board", { _tag: "Document", document })
		Arr.forEach(revealed, (widgetId) => s.send(ViewMessage.RevealedTile({ widgetId })))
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

const keyOf = (scene: Scene, widgetId: string) => {
	const gate = planOf(scene, widgetId).gate
	return gate?._tag === "Request" ? gate.request.key : null
}

/** A tick (or a Reload) answered by the clock at `nowMs`, its spinner run out. */
const refresh = (scene: Scene, nowMs: number, message: ViewMessage = ViewMessage.TickedAutoRefresh()) => {
	const { s } = scene
	s.send(message).expectExact(ReadViewClock, CompleteViewReloadSpin)
	s.resolve(ReadViewClock, ViewMessage.ReadClock({ nowMs }))
	s.resolve(CompleteViewReloadSpin, ViewMessage.CompletedReloadSpin({ version: s.model.refreshVersion }))
}

describe("dashboard refresh", () => {
	it("an auto-refresh rereads only tiles in view; a scrolled-away tile reads the new window once it is back", () =>
		run(
			Effect.gen(function* () {
				const scene = yield* entered(
					boardOf([stat("errors", "errors_summary"), stat("types", "errors_by_type")]),
					["errors", "types"],
				)
				const before = planOf(scene, "types")
				const errorsBefore = keyOf(scene, "errors")
				scene.s.send(ViewMessage.HidTile({ widgetId: "types" }))
				refresh(scene, VIEW_NOW + 60_000)
				assert.notStrictEqual(keyOf(scene, "errors"), errorsBefore)
				assert.deepStrictEqual(planOf(scene, "types"), before)
				scene.s.send(ViewMessage.RevealedTile({ widgetId: "types" }))
				const gate = before.gate
				assert.notStrictEqual(
					keyOf(scene, "types"),
					gate?._tag === "Request" ? gate.request.key : null,
				)
			}),
		))

	it("a tile scrolled away with nothing new to read asks for the same read when it is back", () =>
		run(
			Effect.gen(function* () {
				const scene = yield* entered(boardOf([stat("errors", "errors_summary")]), ["errors"])
				const before = planOf(scene, "errors")
				scene.s.send(ViewMessage.HidTile({ widgetId: "errors" }))
				scene.s.send(ViewMessage.RevealedTile({ widgetId: "errors" }))
				assert.deepStrictEqual(planOf(scene, "errors"), before)
			}),
		))

	it("a 30-day raw SQL board ticking every 10s moves its window once per 30-minute grid step", () =>
		run(
			Effect.gen(function* () {
				const scene = yield* entered(boardOf([sqlTile("orders")], "30d"), ["orders"])
				const first = keyOf(scene, "orders")
				const keys = Arr.map(
					Arr.makeBy(360, (i) => VIEW_NOW + (i + 1) * 10_000),
					(nowMs) => {
						refresh(scene, nowMs)
						return keyOf(scene, "orders")
					},
				)
				assert.strictEqual(Arr.dedupeAdjacent([first, ...keys]).length, 3)
			}),
		))

	it("a tick that leaves the snapped window where it was asks for nothing", () =>
		run(
			Effect.gen(function* () {
				const scene = yield* entered(boardOf([sqlTile("orders")]), ["orders"])
				const plan = planOf(scene, "orders")
				refresh(scene, VIEW_NOW + 30_000)
				// Same gate and generation: the tile's query args are unchanged, so nothing is read.
				assert.deepStrictEqual(planOf(scene, "orders"), plan)
			}),
		))

	it("an explicit Reload reads at the true now, even within the same grid step", () =>
		run(
			Effect.gen(function* () {
				const scene = yield* entered(boardOf([sqlTile("orders")]), ["orders"])
				const key = keyOf(scene, "orders")
				refresh(scene, VIEW_NOW + 30_000, ViewMessage.ClickedReload())
				assert.strictEqual(planOf(scene, "orders").generation, 1)
				assert.notStrictEqual(keyOf(scene, "orders"), key)
			}),
		))

	it("ticks after a Reload return to the snapped grid once, then hold until it moves", () =>
		run(
			Effect.gen(function* () {
				const scene = yield* entered(boardOf([sqlTile("orders")]), ["orders"])
				const snapped = keyOf(scene, "orders")
				refresh(scene, VIEW_NOW + 30_000, ViewMessage.ClickedReload())
				refresh(scene, VIEW_NOW + 40_000)
				assert.strictEqual(keyOf(scene, "orders"), snapped)
				refresh(scene, VIEW_NOW + 50_000)
				assert.strictEqual(keyOf(scene, "orders"), snapped)
			}),
		))

	it("a tile pinned to its own range resolves it on the clock read, so ticks share its key", () =>
		run(
			Effect.gen(function* () {
				const scene = yield* entered(
					boardOf([sqlTile("recent", { type: "relative", value: "1h" })]),
					["recent"],
				)
				const key = keyOf(scene, "recent")
				refresh(scene, VIEW_NOW + 10_000)
				assert.strictEqual(keyOf(scene, "recent"), key)
				refresh(scene, VIEW_NOW + 15_000)
				assert.notStrictEqual(keyOf(scene, "recent"), key)
			}),
		))

	it("a resize that changes the chart's bucket asks for a new request", () =>
		run(
			Effect.gen(function* () {
				const scene = yield* entered(boardOf([throughput]), ["throughput"])
				scene.s.send(ViewMessage.MeasuredTile({ widgetId: "throughput", widthPx: 800 }))
				const wide = keyOf(scene, "throughput")
				// Six hours over 800 points round to one-minute buckets, over 200 to two-minute ones.
				scene.s.send(ViewMessage.MeasuredTile({ widgetId: "throughput", widthPx: 200 }))
				assert.notStrictEqual(keyOf(scene, "throughput"), wide)
			}),
		))
})

describe("a list wider than the cap", () => {
	it("is blocked until narrowed, then asks for the capped window", () =>
		run(
			Effect.gen(function* () {
				const scene = yield* entered(boardOf([logList], "30d"), ["logs"])
				assert.strictEqual(planOf(scene, "logs").gate?._tag, "Range")
				scene.s.send(ViewMessage.ClickedNarrowRange({ widgetId: "logs" }))
				const gate = planOf(scene, "logs").gate
				assert.strictEqual(gate?._tag, "Request")
				const params = gate?._tag === "Request" ? gate.request.params : {}
				assert.deepStrictEqual(
					[params["startTime"], params["endTime"]],
					["2026-09-24 12:00:00", "2026-10-01 12:00:00"],
				)
			}),
		))
})
