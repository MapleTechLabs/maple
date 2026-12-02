// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each state's HTML is held to the baseline the Foldkit list drew before it was removed
// (`__parity__/list-<state>.html`, written while both pages rendered the same markup).
import { componentHtml } from "@maple/views/parity/render"
import { describe, expect, it } from "vitest"
import { listFixtureLayer, listFixtureProps, seededListPage } from "./list-fixtures"
import { LIST_STATES } from "./list-states"

describe("sources list parity", () => {
	it.each(LIST_STATES)("draws %s", async (name, answers) => {
		const html = await componentHtml(
			seededListPage(answers),
			listFixtureProps("org_parity", answers),
			listFixtureLayer(answers),
		)
		await expect(html).toMatchFileSnapshot(`__parity__/list-${name}.html`)
	})
})
