// A drop's layout write and the grid gestures, ported from the Foldkit layout-write and view scene
// tests: what the grid draws while a drop saves or fails, late results, drags, taps and keyboard moves.
import { DashboardDocument } from "@maple/domain/http"
import { Component } from "effect/ui"
import { Story } from "effect/ui/testing"
import { Array as Arr, Effect, Option, Result, Schema, type Scope } from "effect"
import { assert, describe, it } from "vitest"
import { ShowToast } from "../../../app-requests"
import { EDITOR, VIEW_NOW } from "../view-states"
import { viewFixtureProps } from "./fixtures"
import { shownLayoutOf } from "./gestures"
import { canvasGridFor } from "./grid"
import { ReadViewClock, ViewMessage } from "./messages"
import { ViewPageNoDeps } from "./ViewPage"
import { SaveBoardTags } from "./writes"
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

const layoutResult = (generation: number, result: Result.Result<"Synced" | "Behind", string>) =>
	ViewMessage.CompletedLayoutWrite({ generation, result })

const TARGET = { orgId: "org_story", dashboardId: "dash_platform" }

/** The write that sends the last drop's tiles again under `generation`. */
const layoutWrite = (s: Scene, generation: number) =>
	UpdateBoardLayouts.make({ ...TARGET, generation, layouts: s.model.layoutWrite?.changes ?? [] })

describe("a dropped layout's write", () => {
	it("shows live additions and moves during pickup, save and retry", () =>
		run(
			Effect.gen(function* () {
				const initial = documentWith("Board", 6)
				const s = yield* editing(initial)
				const key = gripKey("total-errors", "Total errors")
				s.send(key(" ")).send(key("ArrowRight"))
				const latest = Schema.decodeUnknownSync(DashboardDocument)({
					...initial,
					widgets: [stat("total-errors", 0), stat("error-rate", 5), stat("latency", 9)],
				})
				board(s, latest)
				assert.strictEqual(shownX(s, latest, "latency"), 9)
				assert.strictEqual(shownX(s, latest, "error-rate"), 5)
				s.send(key(" ")).expectExact(layoutWrite(s, 0))
				board(s, initial)
				assert.strictEqual(shownX(s, initial, "total-errors"), 1)
				assert.strictEqual(shownX(s, initial, "error-rate"), 6)
				assert.isUndefined(shownX(s, initial, "latency"))
				s.resolve(UpdateBoardLayouts, layoutResult(0, Result.fail("Unavailable")))
				s.send(ViewMessage.ClickedRetryPersistence()).expectExact(layoutWrite(s, 1))
				assert.strictEqual(shownX(s, initial, "total-errors"), 1)
				assert.strictEqual(shownX(s, initial, "error-rate"), 6)
				s.resolve(UpdateBoardLayouts, layoutResult(1, Result.succeed("Synced")))
			}),
		))

	it("leaves a failed edit its banner and Try again when it saves", () =>
		run(
			Effect.gen(function* () {
				const s = yield* editing()
				drop(s).keepPending(UpdateBoardLayouts)
				s.send(ViewMessage.SavedTags({ tags: ["new"] }))
				s.resolve(
					SaveBoardTags,
					ViewMessage.CompletedWrite({ result: Result.fail("Conflict"), editGeneration: 0 }),
				)
				s.resolve(UpdateBoardLayouts, layoutResult(0, Result.succeed("Synced")))
				assert.strictEqual(s.model.persistenceError, "Conflict")
				s.send(ViewMessage.CameBackOnline()).expectExact(SaveBoardTags)
				s.resolve(
					SaveBoardTags,
					ViewMessage.CompletedWrite({ result: Result.succeed("Synced"), editGeneration: 0 }),
				)
				assert.isNull(s.model.persistenceError)
			}),
		))

	it("draws the narrow projection during a save and restores the pending drop on widening", () =>
		run(
			Effect.gen(function* () {
				const s = yield* editing()
				drop(s).expectExact(layoutWrite(s, 0))
				s.keepPending(UpdateBoardLayouts)
				assert.strictEqual(shownX(s, BOARD, "error-rate"), 9)
				s.send(ViewMessage.MeasuredGrid({ width: 400 })).expectExact(layoutWrite(s, 0))
				assert.strictEqual(shownX(s, BOARD, "error-rate"), 0)
				s.send(ViewMessage.MeasuredGrid({ width: 1200 })).expectExact(layoutWrite(s, 0))
				assert.strictEqual(shownX(s, BOARD, "error-rate"), 9)
				s.resolve(UpdateBoardLayouts, layoutResult(0, Result.succeed("Synced")))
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
})

const gripKey =
	(widgetId: string, label: string) =>
	(key: string, isShift = false) =>
		ViewMessage.PressedGripKey({ widgetId, label, key, isShift })

describe("grid gestures", () => {
	it("applies a pending drop to the floating stored tiles before compacting", () =>
		run(
			Effect.gen(function* () {
				const initial = Schema.decodeUnknownSync(DashboardDocument)({
					...BOARD,
					widgets: [stat("a", 3), { ...stat("b", 0), layout: { x: 0, y: 2, w: 3, h: 2 } }],
				})
				const s = yield* editing(initial)
				const grid = canvasGridFor(initial, s.model.gridWidth)
				assert.isNotNull(grid)
				if (grid === null) return
				const a = gripKey("a", "A")
				s.send(a(" ")).send(a("ArrowLeft"))
				const preview = shownLayoutOf(s.model, grid)
				s.send(a(" ")).expectExact(layoutWrite(s, 0))
				assert.deepStrictEqual(s.model.layoutWrite?.changes, [{ i: "a", x: 2, y: 0, w: 3, h: 2 }])
				assert.deepStrictEqual(shownLayoutOf(s.model, grid), preview)
				s.resolve(UpdateBoardLayouts, layoutResult(0, Result.succeed("Synced")))
				assert.deepStrictEqual(shownLayoutOf(s.model, grid), preview)
			}),
		))

	for (const addWidget of [false, true]) {
		it(`lets a second tile reverse an unconfirmed drop${addWidget ? " across a live addition" : ""}`, () =>
			run(
				Effect.gen(function* () {
					const initial = Schema.decodeUnknownSync(DashboardDocument)({
						...BOARD,
						widgets: [
							stat("a", 0),
							{ ...stat("b", 2), layout: { x: 2, y: 2, w: 3, h: 2 } },
							stat("c", 4),
						],
					})
					const s = yield* editing(initial)
					const a = gripKey("a", "A")
					const b = gripKey("b", "B")
					s.send(a(" ")).send(a("ArrowDown")).send(a(" "))
					const first = layoutWrite(s, 0)
					s.expectExact(first).keepPending(UpdateBoardLayouts)
					assert.deepStrictEqual(s.model.layoutWrite?.changes, [{ i: "a", x: 0, y: 4, w: 3, h: 2 }])

					// Moving B down pushes A back to the top while the board still shows its old boxes.
					s.send(b(" ")).send(b("ArrowDown"))
					const latest = addWidget
						? Schema.decodeUnknownSync(DashboardDocument)({
								...initial,
								widgets: [...initial.widgets, stat("d", 9)],
							})
						: initial
					if (addWidget) board(s, latest)
					const grid = canvasGridFor(latest, s.model.gridWidth)
					assert.isNotNull(grid)
					if (grid !== null) assert.deepStrictEqual(shownLayoutOf(s.model, grid), grid.layout)
					s.send(b(" ")).expectExact(
						first,
						UpdateBoardLayouts.make({
							...TARGET,
							generation: 1,
							layouts: [{ i: "a", x: 0, y: 0, w: 3, h: 2 }],
						}),
					)
					s.resolve(UpdateBoardLayouts, layoutResult(0, Result.succeed("Synced")))
					s.resolve(UpdateBoardLayouts, layoutResult(1, Result.succeed("Synced")))
				}),
			))
	}

	for (const pointerMove of [false, true]) {
		it(`writes a ${pointerMove ? "pointer" : "keyboard"} reversal after a rename clears a saved drop`, () =>
			run(
				Effect.gen(function* () {
					const s = yield* editing()
					const key = gripKey("error-rate", "Error rate")
					if (pointerMove) drop(s)
					else s.send(key(" ")).send(key("ArrowRight")).send(key(" "))
					s.resolve(UpdateBoardLayouts, layoutResult(0, Result.succeed("Synced")))
					assert.strictEqual(s.model.layoutWrite?._tag, "Saved")
					if (pointerMove)
						s.send(
							ViewMessage.PressedGrip({ widgetId: "error-rate", clientX: 1000, clientY: 100 }),
						).send(pointer(400))
					else s.send(key(" ")).send(key("ArrowLeft"))
					board(s, documentWith("Renamed", 3))
					assert.isNull(s.model.layoutWrite)
					s.send(pointerMove ? ViewMessage.ReleasedPointer() : key(" ")).expectExact(
						UpdateBoardLayouts.make({
							...TARGET,
							generation: 1,
							layouts: [{ i: "error-rate", x: 3, y: 0, w: 3, h: 2 }],
						}),
					)
					s.resolve(UpdateBoardLayouts, layoutResult(1, Result.succeed("Synced")))
				}),
			))
	}

	it("keeps space vacated by a saved neighbor without sending the neighbor again", () =>
		run(
			Effect.gen(function* () {
				const s = yield* editing()
				drop(s)
				s.resolve(UpdateBoardLayouts, layoutResult(0, Result.succeed("Synced")))
				const total = gripKey("total-errors", "Total errors")
				s.send(total(" ")).send(total("ArrowRight"))
				const latest = documentWith("Renamed", 3)
				board(s, latest)
				assert.strictEqual(shownX(s, latest, "error-rate"), 9)
				s.send(total(" ")).expectExact(
					UpdateBoardLayouts.make({
						...TARGET,
						generation: 1,
						layouts: [{ i: "total-errors", x: 1, y: 0, w: 3, h: 2 }],
					}),
				)
				assert.strictEqual(shownX(s, latest, "error-rate"), 9)
				s.resolve(UpdateBoardLayouts, layoutResult(1, Result.succeed("Synced")))
			}),
		))

	for (const during of ["keyboard move", "pointer drag", "save", "retry"]) {
		it(`never restores an old drop after its neighbor changes during a ${during}`, () =>
			run(
				Effect.gen(function* () {
					const s = yield* editing()
					drop(s)
					s.resolve(UpdateBoardLayouts, layoutResult(0, Result.succeed("Synced")))
					const total = gripKey("total-errors", "Total errors")
					const saving = during === "save" || during === "retry"
					if (during === "pointer drag")
						s.send(
							ViewMessage.PressedGrip({ widgetId: "total-errors", clientX: 100, clientY: 100 }),
						).send(pointer(200))
					else s.send(total(" ")).send(total("ArrowRight"))
					const renamed = documentWith("Renamed", 3)
					board(s, renamed)
					assert.strictEqual(shownX(s, renamed, "error-rate"), 9)
					if (saving) {
						s.send(total(" ")).expectExact(layoutWrite(s, 1))
						if (during === "retry")
							s.resolve(UpdateBoardLayouts, layoutResult(1, Result.fail("Unavailable")))
						else s.keepPending(UpdateBoardLayouts)
					}

					const moved = documentWith("Moved", 5)
					board(s, moved)
					assert.strictEqual(shownX(s, moved, "error-rate"), 5)
					board(s, BOARD)
					if (during === "retry")
						s.send(ViewMessage.ClickedRetryPersistence()).expectExact(layoutWrite(s, 2))
					assert.strictEqual(shownX(s, BOARD, "error-rate"), 3)
					if (!saving)
						s.send(during === "pointer drag" ? ViewMessage.ReleasedPointer() : total(" "))
					assert.strictEqual(shownX(s, BOARD, "error-rate"), 3)
					s.resolve(
						UpdateBoardLayouts,
						layoutResult(during === "retry" ? 2 : 1, Result.succeed("Synced")),
					)
				}),
			))
	}

	it("does not restore a saved position for a removed tile that is added back", () =>
		run(
			Effect.gen(function* () {
				const s = yield* editing()
				drop(s)
				s.resolve(UpdateBoardLayouts, layoutResult(0, Result.succeed("Synced")))
				const total = gripKey("total-errors", "Total errors")
				s.send(total(" "))
				board(
					s,
					Schema.decodeUnknownSync(DashboardDocument)({
						...BOARD,
						widgets: [stat("total-errors", 0)],
					}),
				)
				board(s, BOARD)
				assert.strictEqual(shownX(s, BOARD, "error-rate"), 3)
				s.send(total(" ")).expectNone()
			}),
		))

	it("keeps a collaborator's edit to a saved neighbor that the preview displaced", () =>
		run(
			Effect.gen(function* () {
				const s = yield* editing(documentWith("Board", 4))
				const rate = gripKey("error-rate", "Error rate")
				const total = gripKey("total-errors", "Total errors")
				s.send(rate(" ")).send(rate("ArrowLeft")).send(rate(" "))
				s.resolve(UpdateBoardLayouts, layoutResult(0, Result.succeed("Synced")))
				s.send(total(" ")).send(total("ArrowRight"))
				assert.strictEqual(s.model.keyboardMove?.preview[1]?.y, 2)
				const latest = documentWith("Board", 5)
				board(s, latest)
				assert.strictEqual(shownX(s, latest, "error-rate"), 5)
				s.send(total(" ")).expectExact(
					UpdateBoardLayouts.make({
						...TARGET,
						generation: 1,
						layouts: [{ i: "total-errors", x: 1, y: 0, w: 3, h: 2 }],
					}),
				)
				s.resolve(UpdateBoardLayouts, layoutResult(1, Result.succeed("Synced")))
			}),
		))

	for (const action of ["drop", "cancel", "unchanged"]) {
		it(`announces the displayed row after a live change and keyboard ${action}`, () =>
			run(
				Effect.gen(function* () {
					const initial = documentWith("Board", 6)
					const s = yield* editing(initial)
					const key = gripKey("error-rate", "Error rate")
					s.send(key(" "))
					if (action !== "unchanged") s.send(key("ArrowLeft"))
					const latest = Schema.decodeUnknownSync(DashboardDocument)({
						...initial,
						widgets: [
							stat("total-errors", 4),
							{ ...stat("error-rate", 6), layout: { x: 6, y: 2, w: 3, h: 2 } },
						],
					})
					board(s, latest)
					if (action === "drop") {
						s.send(key(" ")).expectExact(
							UpdateBoardLayouts.make({
								...TARGET,
								generation: 0,
								layouts: [{ i: "error-rate", x: 5, y: 2, w: 3, h: 2 }],
							}),
						)
						assert.strictEqual(
							s.model.gridAnnouncement,
							"Error rate dropped at column 6, row 3, 3 wide by 2 tall.",
						)
						s.resolve(UpdateBoardLayouts, layoutResult(0, Result.succeed("Synced")))
					} else {
						s.send(key(action === "cancel" ? "Escape" : " ")).expectNone()
						assert.match(s.model.gridAnnouncement, /column 7, row 3, 3 wide by 2 tall\.$/)
					}
				}),
			))
	}

	it("writes a tile dropped back to its original position while the tab is behind", () =>
		run(
			Effect.gen(function* () {
				const s = yield* editing()
				const key = gripKey("error-rate", "Error rate")
				s.send(key(" ")).send(key("ArrowRight")).send(key(" "))
				board(s, documentWith("Board", 4))
				board(s, BOARD)
				s.resolve(UpdateBoardLayouts, layoutResult(0, Result.succeed("Behind")))
					.expectExact(ShowToast)
					.resolve(ShowToast, Component.noop)
				assert.strictEqual(shownX(s, BOARD, "error-rate"), 4)
				s.send(key(" "))
					.send(key("ArrowLeft"))
					.send(key(" "))
					.expectExact(
						UpdateBoardLayouts.make({
							...TARGET,
							generation: 1,
							layouts: [{ i: "error-rate", x: 3, y: 0, w: 3, h: 2 }],
						}),
					)
				board(s, documentWith("Board", 4))
				board(s, BOARD)
				s.resolve(UpdateBoardLayouts, layoutResult(1, Result.succeed("Synced")))
				assert.strictEqual(shownX(s, BOARD, "error-rate"), 3)
			}),
		))

	for (const resize of [false, true]) {
		it(`keeps a neighbor that moved clear of a ${resize ? "resize" : "move"} preview`, () =>
			run(
				Effect.gen(function* () {
					const s = yield* editing()
					const key = gripKey("total-errors", "Total errors")
					s.send(key(" ")).send(key("ArrowRight", resize))
					assert.strictEqual(s.model.keyboardMove?.preview[1]?.y, 2)
					const latest = documentWith("Board", 4)
					board(s, latest)
					s.send(key(" ")).expectExact(
						UpdateBoardLayouts.make({
							...TARGET,
							generation: 0,
							layouts: [
								{ i: "total-errors", x: resize ? 0 : 1, y: 0, w: resize ? 4 : 3, h: 2 },
							],
						}),
					)
					assert.strictEqual(shownX(s, latest, "error-rate"), 4)
					s.resolve(UpdateBoardLayouts, layoutResult(0, Result.succeed("Synced")))
				}),
			))
	}

	it("keeps an unrelated live change while dropping a keyboard move", () =>
		run(
			Effect.gen(function* () {
				const s = yield* editing(documentWith("Board", 6))
				const key = gripKey("total-errors", "Total errors")
				s.send(key(" ")).send(key("ArrowRight"))
				const latest = documentWith("Board", 7)
				board(s, latest)
				s.send(key(" ")).expectExact(
					UpdateBoardLayouts.make({
						...TARGET,
						generation: 0,
						layouts: [{ i: "total-errors", x: 1, y: 0, w: 3, h: 2 }],
					}),
				)
				assert.strictEqual(shownX(s, latest, "error-rate"), 7)
				s.resolve(UpdateBoardLayouts, layoutResult(0, Result.succeed("Synced")))
			}),
		))

	it("lets Space replace a tap whose pointer release was missed", () =>
		run(
			Effect.gen(function* () {
				const s = yield* editing()
				s.send(ViewMessage.PressedGrip({ widgetId: "total-errors", clientX: 100, clientY: 100 }))
				s.send(gripKey("total-errors", "Total errors")(" "))
				assert.strictEqual(s.model.gesture, null)
				assert.strictEqual(s.model.keyboardMove?.widgetId, "total-errors")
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
