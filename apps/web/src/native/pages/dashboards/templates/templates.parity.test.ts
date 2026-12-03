// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each state's HTML is held to the baseline the Foldkit template gallery drew before it was removed
// (`../__parity__/templates-<state>.html`).
import { componentHtml } from "@maple/views/parity/render"
import { describe, expect, it } from "vitest"
import { TEMPLATES_STATES } from "../templates-states"
import { seedOf, templatesFixtureLayer, templatesFixtureProps } from "./fixtures"
import { seededTemplatesPage } from "./TemplatesPage"

describe("dashboard templates parity", () => {
	it.each(TEMPLATES_STATES)("draws %s", async (name, c) => {
		const html = await componentHtml(
			seededTemplatesPage(seedOf(c)),
			templatesFixtureProps("org_parity", c),
			templatesFixtureLayer(c),
		)
		await expect(html).toMatchFileSnapshot(`../__parity__/templates-${name}.html`)
	})
})
