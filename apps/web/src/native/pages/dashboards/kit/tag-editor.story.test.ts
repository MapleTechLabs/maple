// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Story } from "@effect/ui/testing"
import { Effect, type Scope, String as Str } from "effect"
import { assert, describe, expect, it } from "vitest"
import { normalizeTags, TagEditor, TagEditorEvents, TagEditorMessage as Msg } from "./TagEditor"

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))
const PROPS = { id: "tags", open: true, name: "Platform", tags: ["Prod"], allTags: ["prod", "team-a"] }

describe("dashboard tag editor", () => {
	it("normalizes: trimmed, lower-cased, capped at 32, deduped, sorted", () => {
		expect(normalizeTags([" SLO ", "api", "slo", "", Str.repeat(40)("x")])).toEqual([
			"api",
			"slo",
			Str.repeat(32)("x"),
		])
	})

	it("starts on the dashboard's tags; typed tags commit normalised on Enter and Save reports them", () =>
		run(
			Effect.gen(function* () {
				const s = yield* Story.make(TagEditor, PROPS)
				assert.deepStrictEqual(s.model.drafts, ["prod"])
				s.send(Msg.ChangedTagInput({ value: "SLO, api" })).send(
					Msg.PressedTagInputKey({ key: "Enter" }),
				)
				assert.deepStrictEqual(s.model.drafts, ["api", "prod", "slo"])
				assert.strictEqual(s.model.input, "")
				s.send(Msg.PressedTagInputKey({ key: "Backspace" }))
				assert.deepStrictEqual(s.model.drafts, ["api", "prod"])
				s.send(Msg.ClickedSuggestedTag({ tag: "team-a" })).send(Msg.ClickedRemoveTag({ tag: "prod" }))
				s.send(Msg.ChangedTagInput({ value: "draft" })).send(Msg.ClickedSaveTags())
				s.emitted(TagEditorEvents.Saved({ tags: ["api", "draft", "team-a"] }))
				s.send(Msg.ClosedDialog())
				s.emitted(TagEditorEvents.Closed())
			}),
		))
})
