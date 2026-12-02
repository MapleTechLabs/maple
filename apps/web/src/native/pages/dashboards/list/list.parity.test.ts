// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each state's HTML is held to the baseline the Foldkit list drew before it was removed
// (`../__parity__/list-<state>.html`).
import { componentHtml } from "@maple/views/parity/render"
import { describe, expect, it } from "vitest"
import { LIST_STATES } from "../list-states"
import { listFixtureLayer, listFixtureProps, seedOf } from "./fixtures"
import { seededListPage } from "./ListPage"

describe("dashboards list parity", () => {
	it.each(LIST_STATES)("draws %s", async (name, c) => {
		const html = await componentHtml(
			seededListPage(seedOf(c)),
			listFixtureProps("org_parity", c),
			listFixtureLayer(c),
		)
		await expect(html).toMatchFileSnapshot(`../__parity__/list-${name}.html`)
	})
})
