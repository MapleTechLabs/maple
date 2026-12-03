// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each state's HTML is held to the baseline the Foldkit Analytics tab drew (`__parity__/<state>.html`).
import { componentHtml } from "@maple/views/parity/render"
import { describe, expect, it } from "vitest"
import { ORG } from "../fixture-data"
import { analyticsFixtureLayer, analyticsFixtureProps, analyticsSeed, seededAnalyticsPage } from "./fixtures"
import { ANALYTICS_STATES } from "./states"

describe("code review analytics parity", () => {
	it.each(ANALYTICS_STATES)("draws %s", async (name, answers) => {
		const html = await componentHtml(
			seededAnalyticsPage(analyticsSeed(answers)),
			analyticsFixtureProps(ORG, answers),
			analyticsFixtureLayer(answers),
		)
		await expect(html).toMatchFileSnapshot(`__parity__/${name}.html`)
	})
})
