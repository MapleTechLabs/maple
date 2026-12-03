// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each state's HTML is held to the baseline the Foldkit CI tab drew (`__parity__/<state>.html`).
import { componentHtml } from "@maple/views/parity/render"
import { describe, expect, it } from "vitest"
import { ORG } from "../fixture-data"
import { ciFixtureLayer, ciFixtureProps, ciSeed, seededCiPage } from "./fixtures"
import { CI_STATES } from "./states"

describe("code review CI parity", () => {
	it.each(CI_STATES)("draws %s", async (name, answers) => {
		const html = await componentHtml(
			seededCiPage(ciSeed(answers)),
			ciFixtureProps(ORG, answers),
			ciFixtureLayer(answers),
		)
		await expect(html).toMatchFileSnapshot(`__parity__/${name}.html`)
	})
})
