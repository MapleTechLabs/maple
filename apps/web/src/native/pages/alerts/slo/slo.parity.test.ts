// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each state's HTML is held to the baseline the Foldkit SLO page drew
// (`__parity__/<state>.html`, written by that page's own init and update from the same answers).
import { componentHtml } from "@maple/views/parity/render"
import { describe, expect, it } from "vitest"
import { ORG } from "../../../../page/kit/alert-test-rows"
import { seededSloPage, sloFixtureLayer, sloFixtureProps, sloSeed } from "./fixtures"
import { SLO_STATES } from "./states"

describe("SLO page parity", () => {
	it.each(SLO_STATES)("draws %s", async (name, answers) => {
		const html = await componentHtml(
			seededSloPage(sloSeed(answers)),
			sloFixtureProps(ORG, answers),
			sloFixtureLayer(answers),
		)
		await expect(html).toMatchFileSnapshot(`__parity__/${name}.html`)
	})
})
