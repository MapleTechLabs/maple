// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// A drop's layout write and the grid gestures, ported from the Foldkit layout-write and view scene
// tests: what the grid draws while a drop saves or fails, late results, drags, taps and keyboard moves.
import { DashboardDocument } from "@maple/domain/http"
import { Story } from "@effect/ui/testing"
import { Array as Arr, Effect, Option, Result, Schema, type Scope } from "effect"
import { assert, describe, it } from "vitest"
import { EDITOR, VIEW_NOW } from "../view-states"
import { viewFixtureProps } from "./fixtures"
import { shownLayoutOf } from "./gestures"
import { canvasGridFor } from "./grid"
import { ReadViewClock, ViewMessage } from "./messages"
import { ViewPageNoDeps } from "./ViewPage"
import { UpdateBoardLayouts } from "./writes-more"

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const stat = (id: string, x: number) => ({
	id,
	visualization: "stat",
	dataSource: {
		kind: "route",
		endpoint: "errors_summary",
		transform: { reduceToValue: { field: "totalErrors", aggregate: "first" } },
	},
	display: { title: id, unit: "number" },
	layout: { x, y: 0, w: 3, h: 2 },
})

const documentWith = (name: string, errorRateX: number) =>
	Schema.decodeUnknownSync(DashboardDocument)({
		id: "dash_platform",
		name,
		timeRange: { type: "relative", value: "6h" },
		widgets: [stat("total-errors", 0), stat("error-rate", errorRateX)],
		createdAt: "2026-09-19T12:00:00.000Z",
		updatedAt: "2026-09-28T12:00:00.000Z",
		schemaVersion: 3,
	})

const BOARD = documentWith("Board", 3)

/** The board open in edit mode on a measured 1200 px canvas. */
const editing = (document: DashboardDocument = BOARD) =>
	Effect.gen(function* () {
		const s = yield* Story.make(
			ViewPageNoDeps,
			viewFixtureProps("org_story", { search: { mode: "edit" } }),
		)
		s.resolve(ReadViewClock, ViewMessage.ReadClock({ nowMs: VIEW_NOW }))
		s.loaded("grants", EDITOR)
		s.keepPending("themeColors").keepPending("chartRuntime").keepPending("shares")
		s.loaded("board", { _tag: "Document", document })
		s.send(ViewMessage.MeasuredGrid({ width: 1200 }))
		return s
	})

type Scene = Effect.Success<ReturnType<typeof editing>>

const board = (s: Scene, document: DashboardDocument) => s.loaded("board", { _tag: "Document", document })

/** Where the grid draws `id` now, against the board `document`. */
const shownX = (s: Scene, document: DashboardDocument, id: string) => {
	const grid = canvasGridFor(document, s.model.gridWidth)
	assert.isNotNull(grid)
	return Option.getOrUndefined(
		Option.map(
			Arr.findFirst(grid === null ? [] : shownLayoutOf(s.model, grid), (item) => item.i === id),
			(item) => item.x,
		),
	)
}

const pointer = (clientX: number) =>
	ViewMessage.MovedPointer({ clientX, clientY: 100, gridLeft: 0, gridTop: 0 })

/** Drags `error-rate` to the far right, which writes its new box. */
const drop = (s: Scene) =>
	s
		.send(ViewMessage.PressedGrip({ widgetId: "error-rate", clientX: 400, clientY: 100 }))
		.send(pointer(1100))
		.send(ViewMessage.ReleasedPointer())

const layoutResult = (generation: number, result: Result.Result<"Synced", string>) =>
	ViewMessage.CompletedLayoutWrite({ generation, result })

const TARGET = { orgId: "org_story", dashboardId: "dash_platform" }

/** The write that sends the last drop's tiles again under `generation`. */
const layoutWrite = (s: Scene, generation: number) =>
	UpdateBoardLayouts.make({ ...TARGET, generation, layouts: s.model.layoutWrite?.changes ?? [] })

describe("a dropped layout's write", () => {
	it("a failed save draws the stored layout again and Try again sends the same write", () =>
		run(
			Effect.gen(function* () {
				const s = yield* editing()
				drop(s).expectExact(layoutWrite(s, 0))
				const droppedX = shownX(s, BOARD, "error-rate")
				assert.isAbove(droppedX ?? 0, 3)
				s.resolve(UpdateBoardLayouts, layoutResult(0, Result.fail("Conflict")))
				assert.strictEqual(s.model.persistenceError, "Conflict")
				assert.strictEqual(shownX(s, BOARD, "error-rate"), 3)
				s.send(ViewMessage.ClickedRetryPersistence()).expectExact(layoutWrite(s, 1))
				assert.strictEqual(s.model.persistenceError, null)
				assert.strictEqual(shownX(s, BOARD, "error-rate"), droppedX)
				s.resolve(UpdateBoardLayouts, layoutResult(1, Result.succeed("Synced")))
			}),
		))

	it("an older drop's failure arriving after a newer drop changes nothing", () =>
		run(
			Effect.gen(function* () {
				const s = yield* editing()
				drop(s).keepPending(UpdateBoardLayouts)
				s.send(ViewMessage.PressedGrip({ widgetId: "error-rate", clientX: 1100, clientY: 100 }))
				s.send(pointer(500)).send(ViewMessage.ReleasedPointer())
				s.expectExact(UpdateBoardLayouts, UpdateBoardLayouts)
				assert.strictEqual(s.model.layoutWrite?.generation, 1)
				const secondX = shownX(s, BOARD, "error-rate")
				s.resolve(UpdateBoardLayouts, layoutResult(0, Result.fail("Conflict")))
				assert.strictEqual(s.model.persistenceError, null)
				assert.strictEqual(s.model.layoutWrite?._tag, "Saving")
				assert.isTrue(
					Arr.some(
						s.model.layoutWrite?.changes ?? [],
						(change) => change.i === "error-rate" && change.x === 3,
					),
				)
				assert.strictEqual(shownX(s, BOARD, "error-rate"), secondX)
				s.resolve(UpdateBoardLayouts, layoutResult(1, Result.succeed("Synced")))
			}),
		))

	it("a document update while the drop saves keeps drawing it, even the store's own echo", () =>
		run(
			Effect.gen(function* () {
				const s = yield* editing()
				drop(s)
				const droppedX = shownX(s, BOARD, "error-rate") ?? 0
				const renamed = documentWith("Renamed", 3)
				board(s, renamed)
				assert.strictEqual(shownX(s, renamed, "error-rate"), droppedX)
				// The store applies the write optimistically: its echo lands before the server answers.
				const echoed = documentWith("Renamed", droppedX)
				board(s, echoed)
				assert.strictEqual(s.model.layoutWrite?._tag, "Saving")
				// The server then refuses it and the store rolls back: Try again still has the write to send.
				s.resolve(UpdateBoardLayouts, layoutResult(0, Result.fail("Unavailable")))
				board(s, documentWith("Renamed", 3))
				assert.strictEqual(shownX(s, renamed, "error-rate"), 3)
				s.send(ViewMessage.ClickedRetryPersistence()).expectExact(layoutWrite(s, 1))
				s.resolve(UpdateBoardLayouts, layoutResult(1, Result.succeed("Synced")))
			}),
		))

	it("a saved drop clears on the next document", () =>
		run(
			Effect.gen(function* () {
				const s = yield* editing()
				drop(s)
				const droppedX = shownX(s, BOARD, "error-rate") ?? 0
				s.resolve(UpdateBoardLayouts, layoutResult(0, Result.succeed("Synced")))
				assert.strictEqual(s.model.layoutWrite?._tag, "Saved")
				// The store's next document is the saved layout.
				board(s, documentWith("Board", droppedX))
				assert.strictEqual(s.model.layoutWrite, null)
			}),
		))
})

const gripKey = (widgetId: string, label: string) => (key: string) =>
	ViewMessage.PressedGripKey({ widgetId, label, key, isShift: false })

describe("grid gestures", () => {
	it("a grip dragged past the threshold writes the tiles that moved, once, on release", () =>
		run(
			Effect.gen(function* () {
				const s = yield* editing()
				const press = ViewMessage.PressedGrip({
					widgetId: "total-errors",
					clientX: 100,
					clientY: 100,
				})
				s.send(press).send(ViewMessage.ReleasedPointer()).expectNone()
				assert.strictEqual(s.model.gesture, null)
				s.send(press).send(pointer(400)).send(pointer(700))
				assert.strictEqual(s.model.gesture?.isStarted, true)
				s.send(ViewMessage.ReleasedPointer()).expectExact(layoutWrite(s, 0))
				assert.strictEqual(s.model.gesture, null)
				s.resolve(UpdateBoardLayouts, layoutResult(0, Result.succeed("Synced")))
			}),
		))

	it("a window narrowed into another tier mid-drag cancels the drag instead of saving a projection", () =>
		run(
			Effect.gen(function* () {
				const s = yield* editing()
				s.send(ViewMessage.PressedGrip({ widgetId: "total-errors", clientX: 100, clientY: 100 }))
				s.send(pointer(700))
				assert.strictEqual(s.model.gesture?.isStarted, true)
				s.send(ViewMessage.MeasuredGrid({ width: 500 }))
				assert.strictEqual(s.model.gesture, null)
				s.send(ViewMessage.ReleasedPointer()).expectNone()
			}),
		))

	it("a tap whose release was missed does not hijack the next drag", () =>
		run(
			Effect.gen(function* () {
				const s = yield* editing()
				// The release came before the window listeners attached, so no ReleasedPointer arrives.
				s.send(ViewMessage.PressedGrip({ widgetId: "total-errors", clientX: 100, clientY: 100 }))
				s.send(ViewMessage.PressedGrip({ widgetId: "error-rate", clientX: 400, clientY: 100 }))
				assert.strictEqual(s.model.gesture?.widgetId, "error-rate")
				s.send(pointer(1000)).send(ViewMessage.ReleasedPointer()).expectExact(layoutWrite(s, 0))
				const xOf = (id: string) =>
					Option.getOrUndefined(
						Option.map(
							Arr.findFirst(s.model.layoutWrite?.layout ?? [], (item) => item.i === id),
							(item) => item.x,
						),
					)
				assert.strictEqual(xOf("total-errors"), 0)
				assert.isAbove(xOf("error-rate") ?? 0, 0)
				s.resolve(UpdateBoardLayouts, layoutResult(0, Result.succeed("Synced")))
			}),
		))

	it("a window narrowed during a keyboard move puts the tile back without a write", () =>
		run(
			Effect.gen(function* () {
				const s = yield* editing()
				const key = gripKey("total-errors", "Total errors")
				s.send(key(" ")).send(key("ArrowRight"))
				s.send(ViewMessage.MeasuredGrid({ width: 500 })).expectNone()
				assert.strictEqual(s.model.keyboardMove, null)
				assert.match(s.model.gridAnnouncement, /^Move cancelled/)
			}),
		))

	it("a tile picked up with Space moves with the arrows; Escape puts it back without a write", () =>
		run(
			Effect.gen(function* () {
				const s = yield* editing()
				const key = gripKey("total-errors", "Total errors")
				s.send(key(" "))
				assert.match(s.model.gridAnnouncement, /^Picked up Total errors/)
				s.send(key("ArrowRight"))
				assert.strictEqual(shownX(s, BOARD, "total-errors"), 1)
				s.send(key("Escape")).expectNone()
				assert.match(s.model.gridAnnouncement, /^Move cancelled/)
				assert.strictEqual(s.model.keyboardMove, null)
				assert.strictEqual(shownX(s, BOARD, "total-errors"), 0)
			}),
		))
})
