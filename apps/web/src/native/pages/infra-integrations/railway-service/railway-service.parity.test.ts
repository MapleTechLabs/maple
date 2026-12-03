// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each state's HTML is held to the baseline the Foldkit Railway service page drew (`__parity__/<state>.html`).
import { componentHtml } from "@maple/views/parity/render"
import { describe, expect, it } from "vitest"
import { SERVICE_STATES } from "./fixture-data"
import { serviceFixtureLayer, serviceFixtureProps } from "./fixtures"
import { RailwayServicePageNoDeps } from "./RailwayServicePage"

describe("railway service parity", () => {
	it.each(SERVICE_STATES)("draws %s as the Foldkit page did", async (name, answers) => {
		const html = await componentHtml(
			RailwayServicePageNoDeps,
			serviceFixtureProps("org_acme", answers.search ?? { environmentId: "env_prod" }),
			serviceFixtureLayer(answers),
		)
		await expect(html).toMatchFileSnapshot(`__parity__/${name}.html`)
	})
})
