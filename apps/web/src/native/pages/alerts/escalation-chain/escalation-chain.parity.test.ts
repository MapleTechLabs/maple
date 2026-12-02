// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each state's HTML is held to the baseline the Foldkit escalation chain editor drew
// (`__parity__/<state>.html`, written by that page's own init and update from the same answers).
import { componentHtml } from "@maple/views/parity/render"
import { describe, expect, it } from "vitest"
import { ORG } from "../../../../page/kit/alert-test-rows"
import { chainFixtureLayer, chainFixtureProps, chainSeed, seededChainPage } from "./fixtures"
import { CHAIN_STATES } from "./states"

describe("escalation chain parity", () => {
	it.each(CHAIN_STATES)("draws %s", async (name, answers) => {
		const html = await componentHtml(
			seededChainPage(chainSeed(answers)),
			chainFixtureProps(ORG, answers),
			chainFixtureLayer(answers),
		)
		await expect(html).toMatchFileSnapshot(`__parity__/${name}.html`)
	})
})
