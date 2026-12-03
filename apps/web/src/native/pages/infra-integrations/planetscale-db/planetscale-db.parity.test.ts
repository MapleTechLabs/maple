// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each state's HTML is held to the baseline the Foldkit PlanetScale database page drew (`__parity__/<state>.html`).
// Intended difference, baselines updated for it: the scope chips' explanations ("all branches", "showing
// ...") ride on `data-tooltip` for the app's delegated tooltip, where the Foldkit page drew them through
// its own Tooltip submodel and left `data-tooltip` empty.
import { componentHtml } from "@maple/views/parity/render"
import { describe, expect, it } from "vitest"
import { DATABASE_STATES } from "./fixture-data"
import { databaseFixtureLayer, databaseFixtureProps } from "./fixtures"
import { PlanetscaleDatabasePageNoDeps } from "./PlanetscaleDatabasePage"

describe("planetscale database parity", () => {
	it.each(DATABASE_STATES)("draws %s as the Foldkit page did", async (name, answers) => {
		const html = await componentHtml(
			PlanetscaleDatabasePageNoDeps,
			databaseFixtureProps("org_acme", answers),
			databaseFixtureLayer(answers),
		)
		await expect(html).toMatchFileSnapshot(`__parity__/${name}.html`)
	})
})
