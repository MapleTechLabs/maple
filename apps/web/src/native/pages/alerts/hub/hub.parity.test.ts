// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each state's HTML is held to the baseline the Foldkit hub drew (`__parity__/<state>.html`,
// written by that page's own init and update from the same answers). Two baseline edits, each a
// framework limit: the dialog states are drawn settled (no `data-starting-style`), as a native dialog
// draws its first frame; and the first-run figure has no SVG `<title>` (Effect UI's SVG tags have none),
// so it is named by its `aria-label` alone.
import { componentHtml } from "@maple/views/parity/render"
import { describe, expect, it } from "vitest"
import { ORG } from "../../../../page/kit/alert-test-rows"
import { hubFixtureLayer, hubFixtureProps, hubSeed } from "./fixtures"
import { seededHubPage } from "./HubPage"
import { HUB_STATES } from "./states"

describe("alerts hub parity", () => {
	it.each(HUB_STATES)("draws %s", async (name, answers) => {
		const html = await componentHtml(
			seededHubPage(hubSeed(answers)),
			hubFixtureProps(ORG, answers),
			hubFixtureLayer(answers),
		)
		await expect(html).toMatchFileSnapshot(`__parity__/${name}.html`)
	})
})
