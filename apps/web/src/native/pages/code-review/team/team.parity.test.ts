// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each state's HTML is held to the baseline the Foldkit Team tab drew (`__parity__/<state>.html`).
import { componentHtml } from "@maple/views/parity/render"
import { describe, expect, it } from "vitest"
import { ORG } from "../fixture-data"
import { seededTeamPage, teamFixtureLayer, teamFixtureProps } from "./fixtures"
import { TEAM_STATES } from "./states"

describe("code review team parity", () => {
	it.each(TEAM_STATES)("draws %s", async (name, answers) => {
		const html = await componentHtml(
			seededTeamPage(),
			teamFixtureProps(ORG, answers),
			teamFixtureLayer(answers),
		)
		await expect(html).toMatchFileSnapshot(`__parity__/${name}.html`)
	})
})
