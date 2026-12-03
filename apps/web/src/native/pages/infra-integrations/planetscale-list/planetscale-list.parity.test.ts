// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each state's HTML is held to the baseline the Foldkit PlanetScale list drew (`__parity__/<state>.html`).
import { componentHtml } from "@maple/views/parity/render"
import { describe, expect, it } from "vitest"
import { PLANETSCALE_STATES } from "./fixture-data"
import { planetscaleFixtureLayer, planetscaleFixtureProps } from "./fixtures"
import { PlanetscaleListPageNoDeps } from "./PlanetscaleListPage"

describe("planetscale list parity", () => {
	it.each(PLANETSCALE_STATES)("draws %s as the Foldkit page did", async (name, answers) => {
		const html = await componentHtml(
			PlanetscaleListPageNoDeps,
			planetscaleFixtureProps("org_acme", answers.search ?? {}),
			planetscaleFixtureLayer(answers),
		)
		await expect(html).toMatchFileSnapshot(`__parity__/${name}.html`)
	})
})
