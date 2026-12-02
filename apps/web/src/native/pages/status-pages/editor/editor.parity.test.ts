// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each state's HTML is held to the baseline the Foldkit editor drew before it was removed
// (`../__parity__/editor-<state>.html`).
import { componentHtml } from "@maple/views/parity/render"
import { String as Str } from "effect"
import { describe, expect, it } from "vitest"
import { EDITOR_STATES } from "../editor-states"
import { seededEditorPage } from "./EditorPage"
import { editorFixtureLayer, editorFixtureProps, editorReadsOf, editorSeedOf } from "./fixtures"

const ORG = "org_parity"

describe("status page editor parity", () => {
	it.each(EDITOR_STATES)("draws %s", async (name, c) => {
		const html = await componentHtml(
			seededEditorPage(editorSeedOf(ORG, c)),
			editorFixtureProps(ORG, c),
			editorFixtureLayer(editorReadsOf(c)),
		).then(Str.replaceAll(' data-starting-style=""', ""))
		await expect(html).toMatchFileSnapshot(`../__parity__/editor-${name}.html`)
	})
})
