// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each state of the railway card held to the baseline the Foldkit card drew (`__parity__/railway-<state>.html`).
import { componentHtml } from "@maple/views/parity/render"
import { describe, expect, it } from "vitest"
import { railwayLayer, railwayProps, seededRailwayCard } from "./railway-fixtures"
import { RAILWAY_STATES } from "./railway-states"

describe("railway card parity", () => {
	it.each(RAILWAY_STATES)("draws %s", async (name, c) => {
		const html = await componentHtml(seededRailwayCard(c), railwayProps(c), railwayLayer(c))
		await expect(html).toMatchFileSnapshot(`__parity__/railway-${name}.html`)
	})
})
