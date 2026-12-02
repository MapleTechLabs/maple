// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each state's HTML is held to the baseline the Foldkit rule editor drew before it was removed
// (`__parity__/<state>.html`, written by that page's own init and update from the same answers).
import { componentHtml } from "@maple/views/parity/render"
import { describe, expect, it } from "vitest"
import { ORG } from "../../../../page/kit/alert-test-rows"
import { ruleEditorFixtureLayer, ruleEditorFixtureProps, ruleEditorSeed } from "./fixtures"
import { seededRuleEditorPage } from "./RuleEditorPage"
import { EDITOR_STATES } from "./states"

describe("alert rule editor parity", () => {
	it.each(EDITOR_STATES)("draws %s", async (name, answers) => {
		const html = await componentHtml(
			seededRuleEditorPage(ruleEditorSeed(answers)),
			ruleEditorFixtureProps(ORG, answers),
			ruleEditorFixtureLayer(answers),
		)
		await expect(html).toMatchFileSnapshot(`__parity__/${name}.html`)
	})
})
