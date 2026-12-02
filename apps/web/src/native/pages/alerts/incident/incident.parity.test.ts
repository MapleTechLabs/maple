// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each state's HTML is held to the baseline the Foldkit incident page drew before it was removed
// (`__parity__/<state>.html`, written by that page's own init and update from the same answers).
import { componentHtml } from "@maple/views/parity/render"
import { describe, expect, it } from "vitest"
import { ORG } from "../../../../page/kit/alert-test-rows"
import { incidentFixtureLayer, incidentFixtureProps, incidentSeed, seededIncidentPage } from "./fixtures"
import { INCIDENT_STATES } from "./states"

describe("alert incident parity", () => {
	it.each(INCIDENT_STATES)("draws %s", async (name, answers) => {
		const html = await componentHtml(
			seededIncidentPage(incidentSeed(answers)),
			incidentFixtureProps(ORG, answers),
			incidentFixtureLayer(answers),
		)
		await expect(html).toMatchFileSnapshot(`__parity__/${name}.html`)
	})
})
