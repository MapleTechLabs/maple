// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each state's HTML is held to the baseline the Foldkit destination dialog drew
// (`__parity__/<state>.html`, written from the same answers and edits).
import { componentHtml } from "@maple/views/parity/render"
import { describe, expect, it } from "vitest"
import {
	destinationFixtureLayer,
	destinationFixtureProps,
	destinationSeed,
	seededDestinationDialog,
} from "./fixtures"
import { DESTINATION_STATES, EMAIL_STATES } from "./states"

describe("destination dialog parity", () => {
	it.each(DESTINATION_STATES)("draws %s", async (name, state) => {
		const html = await componentHtml(
			seededDestinationDialog(destinationSeed(state)),
			destinationFixtureProps(state),
			destinationFixtureLayer(state),
		)
		await expect(html).toMatchFileSnapshot(`__parity__/${name}.html`)
	})

	it.each(EMAIL_STATES)("draws %s with Clerk on", async (name, state) => {
		const html = await componentHtml(
			seededDestinationDialog(destinationSeed(state)),
			destinationFixtureProps(state, true),
			destinationFixtureLayer(state),
		)
		await expect(html).toMatchFileSnapshot(`__parity__/${name}.html`)
	})
})
