// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each state's HTML is held to the baseline the Foldkit Budgets page drew (`__parity__/<state>.html`).
import { componentHtml } from "@maple/views/parity/render"
import { Array as Arr } from "effect"
import { describe, expect, it } from "vitest"
import { budgetsFixtureLayer, budgetsFixtureProps, budgetsSeed, seededBudgetsPage } from "./fixtures"
import { BUDGETS_STATES } from "./states"

// `refetching` needs a read in flight over a held answer, which a static render cannot draw: its
// scene test holds the same markup (busy panel, the saved switch) on a scene.
const STATIC_STATES = Arr.filter(BUDGETS_STATES, ([name]) => name !== "refetching")

describe("budgets page parity", () => {
	it.each(STATIC_STATES)("draws %s", async (name, answers) => {
		const html = await componentHtml(
			seededBudgetsPage(budgetsSeed(answers)),
			budgetsFixtureProps("org_acme", answers),
			budgetsFixtureLayer(answers),
		)
		await expect(html).toMatchFileSnapshot(`__parity__/${name}.html`)
	})
})
