// Edit-mode flows from the Foldkit view scene test that the main story leaves out: a deleted tile's
// Undo, the picker's add from edit mode or a ranged view, and the tag editor's one write.
import { DashboardDocument } from "@maple/domain/http"

import { HtmlScene } from "effect/ui/html/testing"
import { Scene } from "effect/ui/testing"
import { Menu, MenuEvents } from "@maple/views/kit/Menu"
import { Effect, Result, Schema, type Scope } from "effect"
import { assert, describe, it } from "vitest"

import { TagEditor, TagEditorEvents } from "../kit/TagEditor"
import { EDITOR, VIEW_NOW } from "../view-states"
import { viewFixtureProps } from "./fixtures"
import { ReadViewClock, ViewMessage } from "./messages"
import { ViewPageNoDeps } from "./ViewPage"
import { SaveBoardTags } from "./writes"

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const synced = ViewMessage.CompletedWrite({ result: Result.succeed("Synced") })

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
						editGeneration: 0,
						tags: ["platform", "slo", "checkout"],
					}),
				)
				assert.strictEqual(editorProps().open, false)
				s.resolve(SaveBoardTags, synced)
			}),
		))
})
