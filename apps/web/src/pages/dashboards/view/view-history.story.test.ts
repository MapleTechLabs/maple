import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator, Story } from "effect/ui/testing"
import { Menu, MenuEvents } from "@maple/views/kit/Menu"
import { DateTime, Array as Arr, Effect, Option, type Scope } from "effect"
import { assert, describe, it } from "vitest"

import { BLANK, EDITOR, VIEW_NOW } from "../view-states"
import { writeGateOf } from "./def"
import { viewFixtureProps } from "./fixtures"
import { ReadViewClock, ViewMessage } from "./messages"

import { DESKTOP_MEDIA } from "../../../context"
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
					hasMore: true,
					listedAtMs: VIEW_NOW + 5 * MINUTE,
				})
				// One row of a longer history: the count says it is not all of them.
				s.expect(Locator.text("1+")).toExist()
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
	s.loaded("versions", { rows: [VERSION], hasMore: false, listedAtMs: VIEW_NOW })
	return s
}

describe("dashboard view: history below lg", () => {
	it("opens as a sheet, and picking a version closes it onto the preview", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* HtmlScene.make(ViewPageNoDeps, {
					...viewFixtureProps("org_story", {}),
					media: { ...DESKTOP_MEDIA, isBelowLg: true },
				})
				s.resolve(ReadViewClock, ViewMessage.ReadClock({ nowMs: VIEW_NOW }))
				s.loaded("grants", EDITOR)
				s.keepPending("themeColors").keepPending("chartRuntime").keepPending("shares")
				s.loaded("board", { _tag: "Document", document: BLANK })
				s.childEmit(Menu, "dashboard-more-menu", MenuEvents.SelectedItem({ value: "history" }))
				s.loaded("versions", { rows: [VERSION], hasMore: false, listedAtMs: VIEW_NOW })
				const sheet = HtmlLocator.role("dialog")
				s.expect(sheet).toExist()
				s.click(Locator.inside(sheet, HtmlLocator.role("button", { name: /v2/ })))
				s.keepPending("versionSnapshot")
				s.expect(sheet).toBeAbsent()
				s.expect(HtmlLocator.role("button", { name: "Restore this version" })).toExist()
			}),
		))
})

describe("dashboard view: version list and restore", () => {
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
})
