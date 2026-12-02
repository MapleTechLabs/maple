// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each state's HTML is held to the baseline the Foldkit Railway list drew (`__parity__/<state>.html`).
import { componentHtml } from "@maple/views/parity/render"
import { describe, expect, it } from "vitest"
import { RAILWAY_STATES } from "./fixture-data"
import { railwayFixtureLayer, railwayFixtureProps } from "./fixtures"
import { RailwayListPageNoDeps } from "./RailwayListPage"

describe("railway list parity", () => {
	it.each(RAILWAY_STATES)("draws %s as the Foldkit page did", async (name, answers) => {
		const html = await componentHtml(
			RailwayListPageNoDeps,
			railwayFixtureProps("org_acme", answers.search ?? {}),
			railwayFixtureLayer(answers),
		)
		await expect(html).toMatchFileSnapshot(`__parity__/${name}.html`)
	})
})
