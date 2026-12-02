// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Version history and preview, ported from the Foldkit history and history-preview scene tests.
import { HtmlScene } from "@effect/ui/html/testing"
import { Locator } from "@effect/ui/testing"
import { Menu, MenuEvents } from "@maple/views/kit/Menu"
import { Effect, type Scope } from "effect"
import { describe, it } from "vitest"
import { BLANK, EDITOR, VIEW_NOW } from "../view-states"
import { viewFixtureProps } from "./fixtures"
import { ReadViewClock, ViewMessage } from "./messages"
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
					rows: [{ ...VERSION, createdAt: new Date(VIEW_NOW + 4 * MINUTE).toISOString() }],
					listedAtMs: VIEW_NOW + 5 * MINUTE,
				})
				s.expect(Locator.tag("time")).toHaveText("1m ago")
			}),
		))
})
