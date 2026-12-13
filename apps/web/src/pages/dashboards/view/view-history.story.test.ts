// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Version history and preview, ported from the Foldkit history and history-preview scene tests.
import { Component } from "effect/ui"
import { HtmlScene } from "effect/ui/html/testing"
import { Locator, Story } from "effect/ui/testing"
import { Menu, MenuEvents } from "@maple/views/kit/Menu"
import { DateTime, Array as Arr, Effect, Option, type Scope } from "effect"
import { assert, describe, it } from "vitest"
import { ShowToast } from "../../../app-requests"
import { BLANK, EDITOR, VIEW_NOW } from "../view-states"
import { versionsOf, writeGateOf } from "./def"
import { viewFixtureProps } from "./fixtures"
import { ReadViewClock, ViewMessage } from "./messages"
import { RestoreBoardVersion } from "./share-writes"
import { ViewPageNoDeps } from "./ViewPage"

const expectSteps = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const MINUTE = 60_000

export const VERSION = {
	id: "0192a3b4-0000-7000-8000-000000000002",
	versionNumber: 2,
	changeKind: "widget_added" as const,
	changeSummary: null,
	isRestore: false,
	createdAt: "2026-09-29T12:00:00.000Z",
	createdBy: "user_ada",
}

/** The board open in edit mode, its clock read and the live board answered (a blank board; chart env and shares left reading). */
const opened = Effect.map(
	HtmlScene.make(ViewPageNoDeps, viewFixtureProps("org_story", { search: { mode: "edit" } })),
	(s) => {
		s.resolve(ReadViewClock, ViewMessage.ReadClock({ nowMs: VIEW_NOW }))
		s.loaded("grants", EDITOR)
		s.keepPending("themeColors").keepPending("chartRuntime").keepPending("shares")
		s.loaded("board", { _tag: "Document", document: BLANK })
		return s
	},
)

describe("dashboard view: history", () => {
	it("relative times count from when the list was read, so a row saved after page load never reads as future", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* opened
				s.childEmit(Menu, "dashboard-more-menu", MenuEvents.SelectedItem({ value: "history" }))
				s.loaded("versions", {
					rows: [
						{
							...VERSION,
							createdAt: DateTime.formatIso(DateTime.makeUnsafe(VIEW_NOW + 4 * MINUTE)),
						},
					],
					listedAtMs: VIEW_NOW + 5 * MINUTE,
				})
				s.expect(Locator.tag("time")).toHaveText("1m ago")
			}),
		))
})

/** The same entry as a Story, for the steps that send messages. */
const story = Effect.map(
	Story.make(ViewPageNoDeps, viewFixtureProps("org_story", { search: { mode: "edit" } })),
	(s) => {
		s.resolve(ReadViewClock, ViewMessage.ReadClock({ nowMs: VIEW_NOW }))
		s.loaded("grants", EDITOR)
		s.keepPending("themeColors").keepPending("chartRuntime").keepPending("shares")
		s.loaded("board", { _tag: "Document", document: BLANK })
		return s
	},
)

type Scene = Effect.Success<typeof story>

const isEditing = (s: Scene) => writeGateOf(s.current.props, s.model, s.current.queries()).isEditing

/** The args a query reads now; `undefined` while it is off. */
const argsOf = (s: Scene, name: string) =>
	Option.getOrUndefined(Arr.findFirst(s.queryInfo, (query) => query.name === name))?.args

/** The history panel opened from More (as its menu item sends) and its first list read answered with `VERSION`. */
const listed = (s: Scene) => {
	s.send(ViewMessage.PickedMoreAction({ value: "history" }))
	s.loaded("versions", { rows: [VERSION], listedAtMs: VIEW_NOW })
	return s
}

describe("dashboard view: version list and restore", () => {
	it("opening the panel reads the versions once", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* story
				assert.isUndefined(argsOf(s, "versions"))
				s.send(ViewMessage.PickedMoreAction({ value: "history" }))
				assert.deepStrictEqual(argsOf(s, "versions"), { dashboardId: "dash_platform", generation: 1 })
				s.keepPending("versions")
				s.send(ViewMessage.PickedMoreAction({ value: "history" })).expectNone()
				assert.deepStrictEqual(argsOf(s, "versions"), { dashboardId: "dash_platform", generation: 1 })
			}),
		))

	it("a previewed version reads its snapshot and leaves edit mode until the preview is cancelled", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = listed(yield* story)
				assert.isTrue(isEditing(s))
				s.send(ViewMessage.ClickedVersion({ versionId: VERSION.id }))
				assert.deepStrictEqual(argsOf(s, "versionSnapshot"), {
					dashboardId: "dash_platform",
					versionId: VERSION.id,
				})
				assert.isFalse(isEditing(s))
				s.keepPending("versionSnapshot")
				s.send(ViewMessage.ClickedCancelPreview())
				assert.isUndefined(argsOf(s, "versionSnapshot"))
				assert.isTrue(isEditing(s))
			}),
		))

	it("a confirmed restore writes once, then clears the preview and reads the list again", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = listed(yield* story)
				s.send(ViewMessage.ClickedVersion({ versionId: VERSION.id })).keepPending("versionSnapshot")
				s.send(ViewMessage.ConfirmedRestore()).expectExact(RestoreBoardVersion)
				assert.deepStrictEqual(s.pending[0]?.command.args, {
					dashboardId: "dash_platform",
					versionId: VERSION.id,
					versionNumber: 2,
				})
				s.keepPending(RestoreBoardVersion)
				s.send(ViewMessage.ConfirmedRestore()).expectExact(RestoreBoardVersion)
				s.resolve(
					RestoreBoardVersion,
					ViewMessage.CompletedRestore({ versionNumber: 2, error: null }),
				)
				s.expectExact(ShowToast)
				assert.match(
					JSON.stringify(s.pending[0]?.command.args),
					/"type":"success".*"Restored from v2"/,
				)
				s.resolve(ShowToast, Component.noop)
				assert.strictEqual(s.model.previewedVersionId, null)
				assert.isUndefined(argsOf(s, "versionSnapshot"))
				assert.deepStrictEqual(argsOf(s, "versions"), { dashboardId: "dash_platform", generation: 2 })
				s.keepPending("versions")
			}),
		))

	// Foldkit dropped a late generation-1 answer; here results are keyed by args, so only the
	// read at the current generation can land.
	it("after a restore the list shows the read at the new generation, the restored row first", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = listed(yield* story)
				s.send(ViewMessage.ClickedVersion({ versionId: VERSION.id })).keepPending("versionSnapshot")
				s.send(ViewMessage.ConfirmedRestore())
				s.resolve(
					RestoreBoardVersion,
					ViewMessage.CompletedRestore({ versionNumber: 2, error: null }),
				)
				s.resolve(ShowToast, Component.noop)
				const restored = { ...VERSION, id: "ver_restored", versionNumber: 3, isRestore: true }
				s.loaded("versions", { rows: [restored, VERSION], listedAtMs: VIEW_NOW + 60_000 })
				assert.deepStrictEqual(argsOf(s, "versions"), { dashboardId: "dash_platform", generation: 2 })
				assert.deepStrictEqual(
					Arr.map(versionsOf(s.current.queries()), (row) => row.id),
					["ver_restored", VERSION.id],
				)
			}),
		))
})
