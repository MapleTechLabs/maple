// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each state's HTML is held to the baseline the Foldkit list drew before it was removed
// (`../__parity__/list-<state>.html`).
import { componentHtml } from "@maple/views/parity/render"
import { describe, expect, it } from "vitest"
import { pageId } from "../../../../page/status-pages/shared/test-pages"
import { ENGINEER, LIST_STATES } from "../list-states"
import { listFixtureLayer, listFixtureProps, pagesOf, seedOf } from "./fixtures"
import { seededListPage } from "./ListPage"

describe("status pages list parity", () => {
	it.each(LIST_STATES)("draws %s", async (name, c) => {
		const html = await componentHtml(
			seededListPage(seedOf(c, pageId(1))),
			listFixtureProps("org_parity"),
			listFixtureLayer(pagesOf(c), c.grants ?? ENGINEER),
		)
		await expect(html).toMatchFileSnapshot(`../__parity__/list-${name}.html`)
	})
})
