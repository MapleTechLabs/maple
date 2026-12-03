// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each state's HTML is held to the baseline the Foldkit query panel drew (`__parity__/<state>.html`).
import { componentHtml } from "@maple/views/parity/render"
import { describe, expect, it } from "vitest"
import { panelFixtureLayer, panelFixtureProps, panelSeed, seededQueryPanel } from "./fixtures"
import { PANEL_STATES } from "./states"

describe("query panel parity", () => {
	it.each(PANEL_STATES)("draws %s", async (name, state) => {
		const html = await componentHtml(
			seededQueryPanel(panelSeed(state)),
			panelFixtureProps(state),
			panelFixtureLayer,
		)
		await expect(html).toMatchFileSnapshot(`__parity__/${name}.html`)
	})
})
