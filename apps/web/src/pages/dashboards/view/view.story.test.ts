// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The dashboard view's flows, ported from the Foldkit scene tests: loading and sync, writes and
// the persistence banner, edit mode, the picker, reload, the import notice, variables and keys.
import type { DashboardDocument } from "@maple/domain/http"
import type * as Policy from "@maple/domain/policy"
import { Component } from "effect/ui"
import { Story } from "effect/ui/testing"
import { LinkedCursorMessage } from "@maple/views/kit/charts/LinkedCursor"
import { Array as Arr, Effect, Option, Result, type Scope } from "effect"
import { assert, describe, it } from "vitest"
import { Navigate, ReconnectOrgCollections, ShowToast } from "../../../app-requests"
import { BOARD, EDITOR, IMPORTED, VIEW_NOW, WITH_VARIABLES } from "../view-states"
import { viewFixtureProps } from "./fixtures"
import { CompleteViewReloadSpin, ReadViewClock, ViewMessage } from "./messages"
import { ViewPageNoDeps } from "./ViewPage"
import { AddBoardWidget, DismissBoardImportReport, RemoveBoardWidget, RenameBoard } from "./writes"
import { UpdateBoardLayouts } from "./writes-more"

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

type Enter = Readonly<{
	document?: DashboardDocument
	grants?: ReadonlyArray<Policy.Permission>
	search?: { readonly mode?: "edit"; readonly [key: string]: unknown }
	/** Leaves the live board unanswered. */
	isPending?: boolean
}>

/** The view entered: its clock read, the grants and (unless pending) the live board answered. */
const entered = (options: Enter = {}) =>
	Effect.gen(function* () {
		const s = yield* Story.make(
			ViewPageNoDeps,
			viewFixtureProps("org_story", { search: options.search ?? {} }),
		)
		s.expectExact(ReadViewClock)
		s.resolve(ReadViewClock, ViewMessage.ReadClock({ nowMs: VIEW_NOW }))
		s.loaded("grants", options.grants ?? EDITOR)
		s.keepPending("themeColors").keepPending("chartRuntime").keepPending("shares")
		if (options.isPending === true) s.keepPending("board")
		else s.loaded("board", { _tag: "Document", document: options.document ?? BOARD })
		return s
	})

type Scene = Effect.Success<ReturnType<typeof entered>>

const navigated = (s: Scene) => {
	const args = Option.getOrUndefined(
		Arr.findFirst(s.pending, (entry) => entry.command.name === Navigate.key),
	)?.command.args
	s.resolve(Navigate, Component.noop)
	return args
}

describe("dashboard view: loading and sync", () => {
	it("no live answer in time reads the snapshot and reconnects; Sync again starts a new wait", () =>
		run(
			Effect.gen(function* () {
				const s = yield* entered({ isPending: true })
				s.send(ViewMessage.TimedOutLiveBoard()).expectExact(ReconnectOrgCollections)
				s.resolve(ReconnectOrgCollections, Component.noop)
				assert.strictEqual(s.model.isSnapshotRequested, true)
				s.keepPending("snapshot")
				s.send(ViewMessage.ClickedRetrySync()).expectExact(ReconnectOrgCollections)
				s.resolve(ReconnectOrgCollections, Component.noop)
				assert.strictEqual(s.model.syncAttempt, 1)
				assert.strictEqual(s.model.isSnapshotRequested, false)
				s.keepPending("board")
			}),
		))
})

describe("dashboard view: writes", () => {
	it("a changed title renames the board; a failed write turns editing off until Try again", () =>
		run(
			Effect.gen(function* () {
				const s = yield* entered({ search: { mode: "edit" } })
				s.send(ViewMessage.ClickedTitle())
				assert.strictEqual(s.model.titleDraft, "Platform overview")
				s.send(ViewMessage.ChangedTitleDraft({ value: " Platform " }))
				s.send(ViewMessage.SubmittedTitle()).expectExact(RenameBoard)
				assert.deepStrictEqual(s.pending[0]?.command.args, {
					orgId: "org_story",
					dashboardId: "dash_platform",
					name: "Platform",
				})
				s.resolve(RenameBoard, ViewMessage.CompletedWrite({ result: Result.fail("Failed to fetch") }))
				assert.strictEqual(s.model.persistenceError, "Failed to fetch")
				s.send(ViewMessage.ClickedRetryPersistence())
				assert.strictEqual(s.model.persistenceError, null)
			}),
		))

	it("an unchanged title writes nothing", () =>
		run(
			Effect.gen(function* () {
				const s = yield* entered({ search: { mode: "edit" } })
				s.send(ViewMessage.ClickedTitle())
				s.send(ViewMessage.SubmittedTitle()).expectNone()
				assert.strictEqual(s.model.titleDraft, null)
			}),
		))

	it("deleting a widget removes it with an Undo that outlives the page", () =>
		run(
			Effect.gen(function* () {
				const s = yield* entered({ search: { mode: "edit" } })
				s.send(ViewMessage.PickedWidgetAction({ widgetId: "services", value: "delete" }))
				s.expectExact(RemoveBoardWidget, ShowToast)
				assert.match(
					JSON.stringify(s.pending[1]?.command.args),
					/"title":"Widget removed".*"rootAction":\{"label":"Undo"/,
				)
				s.resolve(RemoveBoardWidget, ViewMessage.CompletedWrite({ result: Result.succeed("Synced") }))
				s.resolve(ShowToast, Component.noop)
			}),
		))

	it("dismissing the import notice removes the report for everyone", () =>
		run(
			Effect.gen(function* () {
				const s = yield* entered({ document: IMPORTED })
				s.send(ViewMessage.ToggledImportReport())
				assert.strictEqual(s.model.isImportReportOpen, true)
				s.send(ViewMessage.ClickedDismissImportReport()).expectExact(DismissBoardImportReport)
				s.resolve(
					DismissBoardImportReport,
					ViewMessage.CompletedWrite({ result: Result.succeed("Synced") }),
				)
				assert.strictEqual(s.model.isImportReportOpen, false)
			}),
		))
})

describe("dashboard view: edit mode and the picker", () => {
	it("Edit carries the viewer's controls into ?mode=edit, without their own range", () =>
		run(
			Effect.gen(function* () {
				const s = yield* entered({ search: { range: "24h", refresh: 30 } })
				s.send(ViewMessage.ClickedToggleEdit())
				assert.deepStrictEqual(navigated(s), {
					url: "/dashboards/dash_platform?mode=edit&refresh=30",
					isReplace: false,
				})
			}),
		))

	it("a pick from view mode adds the widget and carries the board into edit mode", () =>
		run(
			Effect.gen(function* () {
				const s = yield* entered()
				s.send(ViewMessage.ClickedAddWidget())
				assert.strictEqual(s.model.isPickerOpen, true)
				s.send(ViewMessage.ClickedWidgetPreset({ presetId: "stat-error-rate" }))
				s.expectExact(AddBoardWidget, Navigate)
				assert.strictEqual(s.model.isPickerOpen, false)
				s.resolve(AddBoardWidget, ViewMessage.CompletedWrite({ result: Result.succeed("Synced") }))
				assert.deepStrictEqual(navigated(s), {
					url: "/dashboards/dash_platform?mode=edit",
					isReplace: false,
				})
			}),
		))
})

describe("dashboard view: reload and variables", () => {
	it("Reload reads the clock again; the spinner ends on its own version only", () =>
		run(
			Effect.gen(function* () {
				const s = yield* entered()
				s.send(ViewMessage.ClickedReload()).expectExact(ReadViewClock, CompleteViewReloadSpin)
				s.resolve(ReadViewClock, ViewMessage.ReadClock({ nowMs: VIEW_NOW + 1000 }))
				assert.strictEqual(s.model.clockRead, "Reload")
				s.keepPending(CompleteViewReloadSpin).send(ViewMessage.ClickedReload())
				s.resolve(CompleteViewReloadSpin, ViewMessage.CompletedReloadSpin({ version: 1 }))
				assert.strictEqual(s.model.isReloading, true)
				s.resolve(ReadViewClock, ViewMessage.ReadClock({ nowMs: VIEW_NOW + 2000 }))
				s.resolve(CompleteViewReloadSpin, ViewMessage.CompletedReloadSpin({ version: 2 }))
				assert.strictEqual(s.model.isReloading, false)
			}),
		))

	it("a picked variable value rides var-<name> in the URL; the same value navigates nowhere", () =>
		run(
			Effect.gen(function* () {
				const s = yield* entered({ document: WITH_VARIABLES })
				s.send(ViewMessage.PickedVariable({ name: "env", value: "staging" }))
				assert.deepStrictEqual(navigated(s), {
					url: "/dashboards/dash_platform?var-env=staging",
					isReplace: true,
				})
			}),
		))
})

describe("dashboard view: keyboard rearranging", () => {
	it("Space picks a tile up, an arrow moves it, Space drops it as one layout write", () =>
		run(
			Effect.gen(function* () {
				const s = yield* entered({ search: { mode: "edit" } })
				s.send(ViewMessage.MeasuredGrid({ width: 1200 }))
				const key = (k: string) =>
					ViewMessage.PressedGripKey({
						widgetId: "total-errors",
						label: "Total errors",
						key: k,
						isShift: false,
					})
				s.send(key(" "))
				assert.match(s.model.gridAnnouncement, /^Picked up Total errors at column 1, row 1/)
				s.send(key("ArrowDown"))
				s.send(key(" ")).expectExact(UpdateBoardLayouts)
				assert.match(s.model.gridAnnouncement, /^Total errors dropped at/)
				s.resolve(
					UpdateBoardLayouts,
					ViewMessage.CompletedLayoutWrite({ generation: 0, result: Result.succeed("Synced") }),
				)
				assert.strictEqual(s.model.keyboardMove, null)
			}),
		))
})

describe("dashboard view: off-screen tiles", () => {
	it("a tile out of view keeps its plan through a Reload and reads the new window once back", () =>
		run(
			Effect.gen(function* () {
				const s = yield* entered()
				s.send(ViewMessage.RevealedTile({ widgetId: "total-errors" }))
				s.send(ViewMessage.HidTile({ widgetId: "total-errors" }))
				const held = s.model.tiles["total-errors"]?.held
				assert.strictEqual(held?.generation, 0)
				assert.strictEqual(held?.gate?._tag, "Request")
				s.send(ViewMessage.ClickedReload()).expectExact(ReadViewClock, CompleteViewReloadSpin)
				s.resolve(ReadViewClock, ViewMessage.ReadClock({ nowMs: VIEW_NOW + 3_600_000 }))
				s.resolve(CompleteViewReloadSpin, ViewMessage.CompletedReloadSpin({ version: 1 }))
				assert.deepStrictEqual(s.model.tiles["total-errors"]?.held, held)
				s.send(ViewMessage.RevealedTile({ widgetId: "total-errors" }))
				assert.strictEqual(s.model.tiles["total-errors"]?.held, undefined)
				assert.strictEqual(s.model.tiles["total-errors"]?.isRevealed, true)
			}),
		))

	it("an unrevealed tile leaving the viewport holds nothing", () =>
		run(
			Effect.gen(function* () {
				const s = yield* entered()
				s.send(ViewMessage.HidTile({ widgetId: "total-errors" }))
				assert.strictEqual(s.model.tiles["total-errors"], undefined)
			}),
		))
})

describe("dashboard view: expand tile and linked zoom", () => {
	it("expands a tile from its menu and closes cleanly", () =>
		run(
			Effect.gen(function* () {
				const s = yield* entered()
				s.send(ViewMessage.PickedWidgetAction({ widgetId: "services", value: "expand" }))
				assert.strictEqual(s.model.expandedWidgetId, "services")
				s.send(ViewMessage.ClosedExpandedWidget())
				assert.strictEqual(s.model.expandedWidgetId, null)
			}),
		))

	it("zooming a chart updates the viewer time range in view mode, but stays ignored in edit mode", () =>
		run(
			Effect.gen(function* () {
				const view = yield* entered()
				const startMs = Date.parse("2026-10-01T10:00:00.000Z")
				const endMs = Date.parse("2026-10-01T11:30:00.000Z")
				view.send(
					ViewMessage.GotLinkedCursor({
						message: LinkedCursorMessage.SelectedChartRange({ startMs, endMs }),
					}),
				).expectExact(Navigate, ReadViewClock)
				assert.deepStrictEqual(navigated(view), {
					url: "/dashboards/dash_platform?from=2026-10-01T10%3A00%3A00.000Z&to=2026-10-01T11%3A30%3A00.000Z",
					isReplace: true,
				})
				view.resolve(ReadViewClock, ViewMessage.ReadClock({ nowMs: VIEW_NOW }))

				const edit = yield* entered({ search: { mode: "edit" } })
				edit.send(
					ViewMessage.GotLinkedCursor({
						message: LinkedCursorMessage.SelectedChartRange({ startMs, endMs }),
					}),
				).expectNone()
			}),
		))
})
