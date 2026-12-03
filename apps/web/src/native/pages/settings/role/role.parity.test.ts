// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each state's HTML is held to the baseline the Foldkit role editor drew (`__parity__/<state>.html`).
// Intended differences, baselines updated: Foldkit's states were reached by clicks, so its open
// popups (builtin-duplicate, limited-typed) still carried `data-starting-style` and its members-*
// tabs `data-activation-direction="right"`; the native page is seeded, so they are drawn settled.
import { componentHtml } from "@maple/views/parity/render"
import { describe, expect, it } from "vitest"
import { roleEditorFixtureLayer, roleEditorFixturePage, roleEditorFixtureProps } from "./fixtures"
import { ORG, ROLE_EDITOR_STATES } from "./states"

describe("/settings/roles/$roleId parity", () => {
	it.each(ROLE_EDITOR_STATES)("draws %s", async (name, answers) => {
		const html = await componentHtml(
			roleEditorFixturePage(answers),
			roleEditorFixtureProps(ORG, answers),
			roleEditorFixtureLayer(answers),
		)
		await expect(html).toMatchFileSnapshot(`__parity__/${name}.html`)
	})
})
