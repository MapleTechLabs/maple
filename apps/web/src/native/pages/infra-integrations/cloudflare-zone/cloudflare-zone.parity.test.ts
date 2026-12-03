// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each state's HTML is held to the baseline the Foldkit zone page drew (`__parity__/<state>.html`).
import { componentHtml } from "@maple/views/parity/render"
import { describe, expect, it } from "vitest"
import { ZONE_STATES } from "./fixture-data"
import { zoneFixtureLayer, zoneFixtureProps } from "./fixtures"
import { ZonePageNoDeps } from "./ZonePage"

describe("cloudflare zone parity", () => {
	it.each(ZONE_STATES)("draws %s as the Foldkit page did", async (name, answers) => {
		const html = await componentHtml(
			ZonePageNoDeps,
			zoneFixtureProps("org_acme", answers),
			zoneFixtureLayer(answers),
		)
		await expect(html).toMatchFileSnapshot(`__parity__/${name}.html`)
	})
})
