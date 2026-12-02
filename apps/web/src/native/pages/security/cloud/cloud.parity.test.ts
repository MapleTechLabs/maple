// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each state's HTML is held to the baseline the Foldkit page drew before it was removed
// (`__parity__/<state>.html`, written while both pages rendered the same markup).
import { componentHtml } from "@maple/views/parity/render"
import { describe, expect, it } from "vitest"
import { CloudPageNoDeps } from "./CloudPage"
import { CLOUD_STATES, cloudFixtureEnvelope, cloudFixtureLayer } from "./fixtures"

describe("security cloud parity", () => {
	it.each(CLOUD_STATES)("draws %s", async (name, fixture) => {
		const html = await componentHtml(
			CloudPageNoDeps,
			cloudFixtureEnvelope(fixture),
			cloudFixtureLayer(fixture),
		)
		await expect(html).toMatchFileSnapshot(`__parity__/${name}.html`)
	})
})
