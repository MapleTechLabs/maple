// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each state of Search Console's card held to the baseline the Foldkit card drew (`__parity__/search-console-<state>.html`).
import { componentHtml } from "@maple/views/parity/render"
import { describe, expect, it } from "vitest"
import { searchConsoleLayer, searchConsoleProps, seededSearchConsoleCard } from "./search-console-fixtures"
import { SEARCH_CONSOLE_STATES } from "./search-console-states"

describe("Search Console card parity", () => {
	it.each(SEARCH_CONSOLE_STATES)("draws %s", async (name, c) => {
		const html = await componentHtml(
			seededSearchConsoleCard(c),
			searchConsoleProps(c),
			searchConsoleLayer(c),
		)
		await expect(html).toMatchFileSnapshot(`__parity__/search-console-${name}.html`)
	})
})
