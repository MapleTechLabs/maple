// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Failed writes and leaving edit mode, ported from the Foldkit layout-write and persistence scene
// tests: the banner, Try again and coming back online, the picker, the tag editor, and moves.
import { Story } from "@effect/ui/testing"
import { Effect, Result, type Scope } from "effect"
import { assert, describe, it } from "vitest"
import { BOARD, EDITOR, VIEW_NOW } from "../view-states"
import { viewFixtureProps } from "./fixtures"
import { ReadViewClock, ViewMessage } from "./messages"
import { ViewPageNoDeps } from "./ViewPage"
import { SaveBoardTags } from "./writes"
import { UpdateBoardLayouts } from "./writes-more"

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const TARGET = { orgId: "org_story", dashboardId: "dash_platform" }

/** The board open in edit mode on a measured 1200 px canvas. */
const editing = Effect.gen(function* () {
	const s = yield* Story.make(ViewPageNoDeps, viewFixtureProps("org_story", { search: { mode: "edit" } }))
	s.resolve(ReadViewClock, ViewMessage.ReadClock({ nowMs: VIEW_NOW }))
	s.loaded("grants", EDITOR)
	s.keepPending("themeColors").keepPending("chartRuntime").keepPending("shares")
	s.loaded("board", { _tag: "Document", document: BOARD })
	s.send(ViewMessage.MeasuredGrid({ width: 1200 }))
	return s
})

type Scene = Effect.Success<typeof editing>

const failedWrite = ViewMessage.CompletedWrite({ result: Result.fail("Write failed") })

/** Drags `error-rate` to the far right and lets its write fail. */
const failedDrop = (s: Scene) => {
	s.send(ViewMessage.PressedGrip({ widgetId: "error-rate", clientX: 400, clientY: 100 }))
		.send(ViewMessage.MovedPointer({ clientX: 1100, clientY: 100, gridLeft: 0, gridTop: 0 }))
		.send(ViewMessage.ReleasedPointer())
	s.resolve(
		UpdateBoardLayouts,
		ViewMessage.CompletedLayoutWrite({ generation: 0, result: Result.fail("Conflict") }),
	)
}

/** Space on the grip picks the tile up; ArrowRight moves it a column. */
const pickedUp = (s: Scene) =>
	s
		.send(
			ViewMessage.PressedGripKey({
				widgetId: "error-rate",
				label: "Error rate",
				key: " ",
				isShift: false,
			}),
		)
		.send(
			ViewMessage.PressedGripKey({
				widgetId: "error-rate",
				label: "Error rate",
				key: "ArrowRight",
				isShift: false,
			}),
		)

describe("dashboard view: recovering from a failed write", () => {
	it("another write succeeding keeps the failed drop's banner until Try again", () =>
		run(
			Effect.gen(function* () {
				const s = yield* editing
				failedDrop(s)
				s.send(ViewMessage.CompletedWrite({ result: Result.succeed("Synced") }))
				assert.strictEqual(s.model.persistenceError, "Conflict")
				s.send(ViewMessage.ClickedRetryPersistence()).expectHas(UpdateBoardLayouts)
				assert.strictEqual(s.model.persistenceError, null)
				s.resolve(
					UpdateBoardLayouts,
					ViewMessage.CompletedLayoutWrite({ generation: 1, result: Result.succeed("Synced") }),
				)
			}),
		))

	it("coming back online sends the failed write again", () =>
		run(
			Effect.gen(function* () {
				const s = yield* editing
				failedDrop(s)
				s.send(ViewMessage.CameBackOnline()).expectExact(
					UpdateBoardLayouts.make({
						...TARGET,
						generation: 1,
						layouts: s.model.layoutWrite?.changes ?? [],
					}),
				)
				assert.strictEqual(s.model.persistenceError, null)
				s.resolve(
					UpdateBoardLayouts,
					ViewMessage.CompletedLayoutWrite({ generation: 1, result: Result.succeed("Synced") }),
				)
			}),
		))

	it("a failed write closes the widget picker", () =>
		run(
			Effect.gen(function* () {
				const s = yield* editing
				s.send(ViewMessage.ClickedAddWidget())
				assert.strictEqual(s.model.isPickerOpen, true)
				s.send(failedWrite)
				assert.strictEqual(s.model.isPickerOpen, false)
			}),
		))

	it("the tag editor's Save still writes after a failed write", () =>
		run(
			Effect.gen(function* () {
				const s = yield* editing
				s.send(failedWrite)
				s.send(ViewMessage.SavedTags({ tags: ["platform"] })).expectExact(
					SaveBoardTags.make({ ...TARGET, tags: ["platform"] }),
				)
				s.resolve(SaveBoardTags, ViewMessage.CompletedWrite({ result: Result.succeed("Synced") }))
				assert.strictEqual(s.model.persistenceError, null)
			}),
		))
})

describe("dashboard view: leaving edit mode mid move", () => {
	it("going Back to view mode mid keyboard move puts the tile back and frees the grips", () =>
		run(
			Effect.gen(function* () {
				const s = yield* editing
				pickedUp(s)
				assert.isNotNull(s.model.keyboardMove)
				s.props((props) => ({ ...props, search: {} }))
				assert.include(s.subscriptions, "dashboard-edit-mode:false")
				s.send(ViewMessage.LeftEditMode()).expectNone()
				assert.isNull(s.model.keyboardMove)
			}),
		))

	it("going Back mid drag ends the drag where it began", () =>
		run(
			Effect.gen(function* () {
				const s = yield* editing
				s.send(ViewMessage.PressedGrip({ widgetId: "error-rate", clientX: 400, clientY: 100 })).send(
					ViewMessage.MovedPointer({ clientX: 1100, clientY: 100, gridLeft: 0, gridTop: 0 }),
				)
				assert.isNotNull(s.model.gesture)
				s.props((props) => ({ ...props, search: {} }))
				s.send(ViewMessage.LeftEditMode()).expectNone()
				assert.isNull(s.model.gesture)
			}),
		))

	it("a write failing mid keyboard move turns editing off, which puts the tile back without a write", () =>
		run(
			Effect.gen(function* () {
				const s = yield* editing
				pickedUp(s)
				s.send(failedWrite)
				assert.include(s.subscriptions, "dashboard-edit-mode:false")
				s.send(ViewMessage.LeftEditMode()).expectNone()
				assert.isNull(s.model.keyboardMove)
			}),
		))
})
