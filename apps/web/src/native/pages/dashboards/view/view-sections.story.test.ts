// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Dashboard groups, ported from the Foldkit sections scene test: moves across groups, the viewer's
// collapse and tab in the URL, renames, the group's own picker, and what each structural edit writes.
import { DashboardDocument, ROOT_CONTAINER_KEY } from "@maple/domain/http"
import { Component } from "@effect/ui"
import { Story } from "@effect/ui/testing"
import { Array as Arr, Effect, Option, Result, Schema, type Scope } from "effect"
import { assert, describe, it } from "vitest"
import { applySectionEdit, SectionEdit } from "../../../../page/dashboards/view/section-edit"
import { Navigate } from "../../../app-requests"
import { EDITOR, VIEW_NOW } from "../view-states"
import { viewFixtureProps } from "./fixtures"
import { ReadViewClock, ViewMessage } from "./messages"
import { ViewPageNoDeps } from "./ViewPage"
import { EditBoardSections, UpdateBoardLayouts } from "./writes-more"

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const stat = (id: string, target?: { sectionId: string; tabId: string }) => ({
	id,
	visualization: "stat",
	dataSource: {
		kind: "route",
		endpoint: "errors_summary",
		transform: { reduceToValue: { field: id, aggregate: "first" } },
	},
	display: { title: id, unit: "number" },
	layout: { x: 0, y: 0, w: 3, h: 2 },
	...target,
})

const SECTIONS = [
	{
		id: "s1",
		title: "Latency",
		tabs: [
			{ id: "a", title: "Overview" },
			{ id: "b", title: "Breakdown" },
		],
	},
	{ id: "s2", title: "Errors", tabs: [{ id: "c", title: "Errors" }] },
]

const groupedWith = (widgets: ReadonlyArray<unknown>) =>
	Schema.decodeUnknownSync(DashboardDocument)({
		id: "dash_platform",
		name: "Grouped",
		timeRange: { type: "relative", value: "6h" },
		widgets,
		sections: SECTIONS,
		createdAt: "2026-09-19T12:00:00.000Z",
		updatedAt: "2026-09-28T12:00:00.000Z",
		schemaVersion: 3,
	})

const GROUPED = groupedWith([
	stat("root"),
	stat("in-a", { sectionId: "s1", tabId: "a" }),
	stat("in-b", { sectionId: "s1", tabId: "b" }),
])

/** `in-a` moved from s1's first tab into s2, as another editor's write would. */
const MOVED = groupedWith([
	stat("root"),
	stat("in-a", { sectionId: "s2", tabId: "c" }),
	stat("in-b", { sectionId: "s1", tabId: "b" }),
])

const TARGET = { orgId: "org_story", dashboardId: "dash_platform" }

/** The board open in edit mode on a measured 1200 px canvas. */
const entered = (document: DashboardDocument = GROUPED) =>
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

type Scene = Effect.Success<ReturnType<typeof entered>>

/** Asserts the page issued exactly `edit` as one group write, then settles it. */
const expectSectionWrite = (s: Scene, edit: SectionEdit) => {
	s.expectExact(EditBoardSections.make({ ...TARGET, edit }))
	s.resolve(EditBoardSections, ViewMessage.CompletedWrite({ result: Result.succeed("Synced") }))
}

/** What the write's Command makes of the board: the same edit over the same document. */
const applied = (edit: SectionEdit, ids: ReadonlyArray<string> = []) => {
	const queue = [...ids]
	return applySectionEdit(edit, GROUPED, GROUPED.updatedAt, () => queue.shift() ?? "")
}

const navigatedTo = (s: Scene) => {
	const args = Option.getOrUndefined(
		Arr.findFirst(s.pending, (entry) => entry.command.name === Navigate.key),
	)?.command.args
	s.resolve(Navigate, Component.noop)
	return args
}

describe("dashboard groups: moves", () => {
	it("a widget whose group was deleted lies on the board's root grid and can still be dragged", () =>
		run(
			Effect.gen(function* () {
				const s = yield* entered(
					groupedWith([stat("root"), stat("orphan", { sectionId: "gone", tabId: "x" })]),
				)
				s.send(ViewMessage.PressedGrip({ widgetId: "orphan", clientX: 10, clientY: 10 }))
				assert.strictEqual(s.model.gesture?.widgetId, "orphan")
				s.send(ViewMessage.MovedPointer({ clientX: 700, clientY: 10, gridLeft: 0, gridTop: 0 }))
				s.send(ViewMessage.ReleasedPointer()).expectExact(UpdateBoardLayouts)
				assert.isDefined(s.model.layoutWrite)
				assert.strictEqual(s.model.layoutWrite?.key, ROOT_CONTAINER_KEY)
				assert.deepStrictEqual(
					Arr.map(s.model.layoutWrite?.changes ?? [], (change) => change.i),
					["orphan"],
				)
				s.resolve(
					UpdateBoardLayouts,
					ViewMessage.CompletedLayoutWrite({ generation: 0, result: Result.succeed("Synced") }),
				)
			}),
		))

	it("a tile moved to another group mid-drag ends the drag without writing the old group's preview", () =>
		run(
			Effect.gen(function* () {
				const s = yield* entered()
				s.send(ViewMessage.PressedGrip({ widgetId: "in-a", clientX: 10, clientY: 10 }))
				s.send(ViewMessage.MovedPointer({ clientX: 700, clientY: 10, gridLeft: 0, gridTop: 0 }))
				assert.strictEqual(s.model.gesture?.isStarted, true)
				s.loaded("board", { _tag: "Document", document: MOVED })
				assert.strictEqual(s.model.gesture, null)
				s.send(ViewMessage.ReleasedPointer()).expectNone()
			}),
		))

	it("a tile moved to another group during a keyboard move goes back without a write", () =>
		run(
			Effect.gen(function* () {
				const s = yield* entered()
				const key = (value: string) =>
					ViewMessage.PressedGripKey({
						widgetId: "in-a",
						label: "In A",
						key: value,
						isShift: false,
					})
				s.send(key(" ")).send(key("ArrowRight"))
				assert.strictEqual(s.model.keyboardMove?.widgetId, "in-a")
				s.loaded("board", { _tag: "Document", document: MOVED })
				assert.strictEqual(s.model.keyboardMove, null)
				assert.match(s.model.gridAnnouncement, /^Move cancelled/)
				s.expectNone()
			}),
		))
})

describe("dashboard groups: the viewer's view", () => {
	it("a chevron collapses the group for this viewer only, in the URL", () =>
		run(
			Effect.gen(function* () {
				const s = yield* entered()
				s.send(ViewMessage.ClickedSectionChevron({ sectionId: "s1", collapsed: true }))
				s.expectExact(Navigate)
				assert.deepStrictEqual(navigatedTo(s), {
					url: "/dashboards/dash_platform?mode=edit&collapsed=s1",
					isReplace: true,
				})
			}),
		))

	it("a tab click writes the active tab to the URL and nothing to the board", () =>
		run(
			Effect.gen(function* () {
				const s = yield* entered()
				s.send(ViewMessage.ClickedSectionTab({ sectionId: "s1", tabId: "b" })).expectExact(Navigate)
				assert.deepStrictEqual(navigatedTo(s), {
					url: "/dashboards/dash_platform?mode=edit&tab=s1%3Ab",
					isReplace: true,
				})
			}),
		))
})

describe("dashboard groups: edits", () => {
	it("a rename commits once, trimmed; an unchanged or empty title writes nothing", () =>
		run(
			Effect.gen(function* () {
				const s = yield* entered()
				s.send(ViewMessage.StartedRename({ sectionId: "s1", tabId: null }))
				assert.strictEqual(s.model.rename?.draft, "Latency")
				s.send(ViewMessage.SubmittedRename()).expectNone()
				s.send(ViewMessage.StartedRename({ sectionId: "s1", tabId: null }))
				s.send(ViewMessage.ChangedRenameDraft({ value: "  " }))
				s.send(ViewMessage.SubmittedRename()).expectNone()
				assert.strictEqual(s.model.rename, null)
				s.send(ViewMessage.StartedRename({ sectionId: "s1", tabId: null }))
				s.send(ViewMessage.ChangedRenameDraft({ value: "  SLOs " })).send(
					ViewMessage.SubmittedRename(),
				)
				expectSectionWrite(s, SectionEdit.RenameSection({ sectionId: "s1", title: "SLOs" }))
			}),
		))

	it("a group's own + opens the picker aimed at its tab, and closing it resets the aim", () =>
		run(
			Effect.gen(function* () {
				const s = yield* entered()
				s.send(ViewMessage.ClickedAddSectionWidget({ sectionId: "s1", tabId: "a" }))
				assert.strictEqual(s.model.isPickerOpen, true)
				assert.deepStrictEqual(s.model.pickerTarget, { sectionId: "s1", tabId: "a" })
				s.send(ViewMessage.ClosedPicker())
				assert.strictEqual(s.model.pickerTarget, null)
				s.send(ViewMessage.ClickedAddSectionWidget({ sectionId: "s1", tabId: "a" }))
				s.send(ViewMessage.ClickedAddWidget())
				assert.strictEqual(s.model.pickerTarget, null)
			}),
		))

	it("deleting a group can keep its widgets on the root canvas, below the root's", () =>
		run(
			Effect.gen(function* () {
				const s = yield* entered()
				s.send(ViewMessage.PickedSectionAction({ sectionId: "s1", value: "delete" }))
				assert.strictEqual(s.model.isSectionDialogOpen, true)
				s.send(ViewMessage.ConfirmedDeleteSection({ action: "ungroup" }))
				const edit = SectionEdit.DeleteSection({ sectionId: "s1", action: "ungroup" })
				expectSectionWrite(s, edit)
				const next = applied(edit)
				assert.deepStrictEqual(
					Arr.map(next.sections ?? [], (section) => section.id),
					["s2"],
				)
				assert.deepStrictEqual(
					Arr.map(
						Arr.filter(next.widgets, (widget) => widget.sectionId === undefined),
						(widget) => widget.layout.y,
					),
					[0, 2, 2],
				)
			}),
		))

	it("deleting a tab moves its widgets to the first remaining tab, below what it holds", () =>
		run(
			Effect.gen(function* () {
				const s = yield* entered()
				s.send(ViewMessage.ClickedDeleteTab({ sectionId: "s1", tabId: "b" }))
				assert.strictEqual(s.model.isTabDialogOpen, true)
				s.send(ViewMessage.ConfirmedDeleteTab({ action: "move" }))
				const edit = SectionEdit.DeleteTab({ sectionId: "s1", tabId: "b", action: "move" })
				expectSectionWrite(s, edit)
				const next = applied(edit)
				assert.deepStrictEqual(
					Arr.map(next.sections?.[0]?.tabs ?? [], (tab) => tab.id),
					["a"],
				)
				const moved = Option.getOrUndefined(
					Arr.findFirst(next.widgets, (widget) => widget.id === "in-b"),
				)
				assert.strictEqual(moved?.tabId, "a")
				assert.strictEqual(moved?.layout.y, 2)
			}),
		))

	it("a new group mints its id, then its tab's", () =>
		run(
			Effect.gen(function* () {
				const s = yield* entered()
				s.send(ViewMessage.PickedMoreAction({ value: "add-group" }))
				const edit = SectionEdit.AddSection()
				expectSectionWrite(s, edit)
				assert.deepStrictEqual(applied(edit, ["g1", "t1"]).sections?.at(-1), {
					id: "g1",
					title: "New group",
					tabs: [{ id: "t1", title: "New group" }],
				})
			}),
		))
})
