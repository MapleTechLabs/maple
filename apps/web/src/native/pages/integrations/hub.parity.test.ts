// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each state's HTML is held to the baseline the Foldkit hub drew (`__parity__/hub-<state>.html`).
import { componentHtml } from "@maple/views/parity/render"
import { describe, expect, it } from "vitest"
import { hubFixtureLayer, hubFixtureProps, seededHubPage } from "./hub-fixtures"
import { HUB_STATES } from "./hub-states"

describe("integrations hub parity", () => {
	it.each(HUB_STATES)("draws %s", async (name, answers) => {
		const html = await componentHtml(
			seededHubPage(answers),
			hubFixtureProps("org_parity", answers),
			hubFixtureLayer(answers),
		)
		await expect(html).toMatchFileSnapshot(`__parity__/hub-${name}.html`)
	})
})
