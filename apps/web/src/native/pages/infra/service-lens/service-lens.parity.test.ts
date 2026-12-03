// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each state's HTML is held to the baseline the Foldkit service lens drew (`__parity__/<state>.html`).
import { componentHtml } from "@maple/views/parity/render"
import { describe, expect, it } from "vitest"
import { SERVICE_LENS_STATES } from "./fixture-data"
import { serviceLensFixtureLayer, serviceLensFixtureProps } from "./fixtures"
import { ServiceLensPageNoDeps } from "./ServiceLensPage"

describe("service lens parity", () => {
	it.each(SERVICE_LENS_STATES)("draws %s as the Foldkit page did", async (name, answers) => {
		const html = await componentHtml(
			ServiceLensPageNoDeps,
			serviceLensFixtureProps("org_acme", answers),
			serviceLensFixtureLayer(answers),
		)
		await expect(html).toMatchFileSnapshot(`__parity__/${name}.html`)
	})
})
