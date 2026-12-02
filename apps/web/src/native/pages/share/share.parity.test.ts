// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each state's HTML is held to the baseline the Foldkit share page drew before it was removed
// (`../dashboards/__parity__/share-<state>.html`).
import { componentHtml } from "@maple/views/parity/render"
import { describe, expect, it } from "vitest"
import { SHARE_STATES } from "../dashboards/share-states"
import { seedOf, shareFixtureLayer, shareFixtureProps } from "./fixtures"
import { seededSharePage } from "./SharePage"

describe("share page parity", () => {
	it.each(SHARE_STATES)("draws %s", async (name, c) => {
		const html = await componentHtml(
			seededSharePage(seedOf(c)),
			shareFixtureProps(c),
			shareFixtureLayer(c),
		)
		await expect(html).toMatchFileSnapshot(`../dashboards/__parity__/share-${name}.html`)
	})
})
