// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each state of the PlanetScale card held to the baseline the Foldkit card drew (`__parity__/planetscale-<state>.html`).
import { componentHtml } from "@maple/views/parity/render"
import { describe, expect, it } from "vitest"
import { planetscaleLayer, planetscaleProps, seededPlanetscaleCard } from "./planetscale-fixtures"
import { PLANETSCALE_STATES } from "./planetscale-states"

describe("planetscale card parity", () => {
	it.each(PLANETSCALE_STATES)("draws %s", async (name, c) => {
		const html = await componentHtml(seededPlanetscaleCard(c), planetscaleProps(c), planetscaleLayer(c))
		await expect(html).toMatchFileSnapshot(`__parity__/planetscale-${name}.html`)
	})
})
