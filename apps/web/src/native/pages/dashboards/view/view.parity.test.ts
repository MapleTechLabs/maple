// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each state's HTML is held to the baseline the Foldkit view drew before it was removed
// (`../__parity__/view-<state>.html`).
import { componentHtml } from "@maple/views/parity/render"
import { describe, expect, it } from "vitest"
import { VIEW_ORG, VIEW_STATES } from "../view-states"
import { seedOf, viewFixtureLayer, viewFixtureProps } from "./fixtures"
import { seededViewPage } from "./ViewPage"

describe("dashboard view parity", () => {
	it.each(VIEW_STATES)("draws %s", async (name, c) => {
		const html = await componentHtml(
			seededViewPage(seedOf(c)),
			viewFixtureProps(VIEW_ORG, c),
			viewFixtureLayer(c),
		)
		await expect(html).toMatchFileSnapshot(`../__parity__/view-${name}.html`)
	})
})
