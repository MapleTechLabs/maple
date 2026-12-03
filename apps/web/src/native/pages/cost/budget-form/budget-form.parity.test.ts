// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each state's HTML is held to the baseline the Foldkit budget editor drew (`__parity__/<state>.html`).
import { componentHtml } from "@maple/views/parity/render"
import { describe, expect, it } from "vitest"
import {
	budgetFormFixtureLayer,
	budgetFormFixtureProps,
	budgetFormSeed,
	seededBudgetFormPage,
} from "./fixtures"
import { BUDGET_FORM_STATES, ORG } from "./states"

describe("budget form parity", () => {
	it.each(BUDGET_FORM_STATES)("draws %s", async (name, answers) => {
		const html = await componentHtml(
			seededBudgetFormPage(budgetFormSeed(answers)),
			budgetFormFixtureProps(ORG, answers),
			budgetFormFixtureLayer(answers),
		)
		await expect(html).toMatchFileSnapshot(`__parity__/${name}.html`)
	})
})
