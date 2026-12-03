// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each state's HTML is held to the baseline the Foldkit Google Cloud list drew (`__parity__/<state>.html`).
// Intended difference: in resources, resources-filtered and resources-empty each type and project Select sits in
// a `display: contents` div, the one root an Effect UI component renders; the trigger and its markup are unchanged.
import { componentHtml } from "@maple/views/parity/render"
import { describe, expect, it } from "vitest"
import { GCP_LIST_STATES } from "./fixture-data"
import { gcpListFixtureLayer, gcpListFixtureProps } from "./fixtures"
import { GcpListPageNoDeps } from "./GcpListPage"

describe("google cloud list parity", () => {
	it.each(GCP_LIST_STATES)("draws %s as the Foldkit page did", async (name, answers) => {
		const html = await componentHtml(
			GcpListPageNoDeps,
			gcpListFixtureProps("org_acme", answers),
			gcpListFixtureLayer(answers),
		)
		await expect(html).toMatchFileSnapshot(`__parity__/${name}.html`)
	})
})
