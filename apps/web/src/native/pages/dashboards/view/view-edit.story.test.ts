// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Edit-mode flows from the Foldkit view scene test that the main story leaves out: a deleted tile's
// Undo, the picker's add from edit mode or a ranged view, and the tag editor's one write.
import { DashboardDocument } from "@maple/domain/http"
import { Component } from "@effect/ui"
import { HtmlScene } from "@effect/ui/html/testing"
import { Scene, Story } from "@effect/ui/testing"
import { Menu, MenuEvents } from "@maple/views/kit/Menu"
import { Array as Arr, Effect, Option, Result, Schema, type Scope } from "effect"
import { assert, describe, it } from "vitest"
import { Navigate, ShowToast } from "../../../app-requests"
import { TagEditor, TagEditorEvents } from "../kit/TagEditor"
import { BOARD, EDITOR, VIEW_NOW } from "../view-states"
import { viewFixtureProps } from "./fixtures"
import { ReadViewClock, ViewMessage } from "./messages"
import { ViewPageNoDeps } from "./ViewPage"
import { AddBoardWidget, RemoveBoardWidget, SaveBoardTags } from "./writes"

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

type Search = { readonly mode?: "edit"; readonly range?: string; readonly tab?: string }

const entered = (search: Search) =>
	Effect.gen(function* () {
		const s = yield* Story.make(ViewPageNoDeps, viewFixtureProps("org_story", { search }))
		s.resolve(ReadViewClock, ViewMessage.ReadClock({ nowMs: VIEW_NOW }))
		s.loaded("grants", EDITOR)
		s.keepPending("themeColors").keepPending("chartRuntime").keepPending("shares")
		s.loaded("board", { _tag: "Document", document: BOARD })
		return s
	})

type Entered = Effect.Success<ReturnType<typeof entered>>

const argsOf = (s: Entered, key: string) =>
	Option.getOrUndefined(Arr.findFirst(s.pending, (entry) => entry.command.name === key))?.command.args

const synced = ViewMessage.CompletedWrite({ result: Result.succeed("Synced") })

/** What the Undo toast hands the root: which board, and which widgets it restores. */
const UndoToast = Schema.Struct({
	title: Schema.String,
	rootAction: Schema.Struct({
		label: Schema.String,
		action: Schema.TaggedStruct("RestoreDashboardWidgets", {
			dashboardId: Schema.String,
			widgets: Schema.Array(Schema.Struct({ id: Schema.String })),
		}),
	}),
})

describe("dashboard view: deleting a tile", () => {
	it("the Undo the root runs restores that tile on this board, so it works after leaving", () =>
		run(
			Effect.gen(function* () {
				const s = yield* entered({ mode: "edit" })
				s.send(ViewMessage.PickedWidgetAction({ widgetId: "total-errors", value: "delete" }))
				s.expectExact(RemoveBoardWidget, ShowToast)
				const toast = Schema.decodeUnknownSync(UndoToast)(argsOf(s, ShowToast.key))
				assert.strictEqual(toast.rootAction.label, "Undo")
				assert.strictEqual(toast.rootAction.action.dashboardId, "dash_platform")
				assert.deepStrictEqual(
					Arr.map(toast.rootAction.action.widgets, (widget) => widget.id),
					["total-errors"],
				)
				s.resolve(RemoveBoardWidget, synced).resolve(ShowToast, Component.noop)
			}),
		))
})

describe("dashboard view: the widget picker", () => {
	it("a pick in edit mode adds the widget and closes the picker, navigating nowhere", () =>
		run(
			Effect.gen(function* () {
				const s = yield* entered({ mode: "edit" })
				s.send(ViewMessage.ClickedAddWidget())
				assert.strictEqual(s.model.isPickerOpen, true)
				s.send(ViewMessage.ClickedWidgetPreset({ presetId: "stat-total-logs" }))
				s.expectExact(AddBoardWidget)
				assert.strictEqual(s.model.isPickerOpen, false)
				s.resolve(AddBoardWidget, synced)
			}),
		))

	it("a pick from a ranged view enters edit mode on the board's range, keeping the viewer's tab", () =>
		run(
			Effect.gen(function* () {
				const s = yield* entered({ range: "7d", tab: "a" })
				s.send(ViewMessage.ClickedWidgetPreset({ presetId: "stat-total-logs" }))
				s.expectExact(AddBoardWidget, Navigate)
				assert.deepStrictEqual(argsOf(s, Navigate.key), {
					url: "/dashboards/dash_platform?mode=edit&tab=a",
					isReplace: false,
				})
				s.resolve(AddBoardWidget, synced).resolve(Navigate, Component.noop)
			}),
		))
})

/** A tagged board with no tiles: no grid to measure. */
const TAGGED = Schema.decodeSync(DashboardDocument)({
	id: "dash_platform",
	name: "Platform overview",
	tags: ["platform", "slo"],
	timeRange: { type: "relative", value: "6h" },
	widgets: [],
	createdAt: "2026-09-19T12:00:00.000Z",
	updatedAt: "2026-09-28T12:00:00.000Z",
	schemaVersion: 3,
})

/** What the page hands the tag editor. */
const EditorProps = Schema.Struct({ open: Schema.Boolean, tags: Schema.Array(Schema.String) })

describe("dashboard view: tags", () => {
	it("Tags opens the editor on the board's tags; Save writes what it holds", () =>
		run(
			Effect.gen(function* () {
				const s = yield* HtmlScene.make(
					ViewPageNoDeps,
					viewFixtureProps("org_story", { search: { mode: "edit" } }),
				)
				s.resolve(ReadViewClock, ViewMessage.ReadClock({ nowMs: VIEW_NOW }))
				s.loaded("grants", EDITOR)
				s.keepPending("themeColors").keepPending("chartRuntime").keepPending("shares")
				s.loaded("board", { _tag: "Document", document: TAGGED })
				s.childEmit(Menu, "dashboard-more-menu", MenuEvents.SelectedItem({ value: "tags" }))
				s.keepPending("orgTags")
				const editorProps = () =>
					Schema.decodeUnknownSync(EditorProps)(
						Scene.children(s.current.view(), TagEditor)[0]?.props,
					)
				assert.deepStrictEqual(editorProps(), { open: true, tags: ["platform", "slo"] })
				s.childEmit(
					TagEditor,
					"dashboard-view-tag-editor-1",
					TagEditorEvents.Saved({ tags: ["platform", "slo", "checkout"] }),
				)
				s.expectExact(
					SaveBoardTags.make({
						orgId: "org_story",
						dashboardId: "dash_platform",
						tags: ["platform", "slo", "checkout"],
					}),
				)
				assert.strictEqual(editorProps().open, false)
				s.resolve(SaveBoardTags, synced)
			}),
		))
})
