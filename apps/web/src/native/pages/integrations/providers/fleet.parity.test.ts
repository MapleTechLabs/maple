// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each state of Fleet's card held to the baseline the Foldkit card drew (`__parity__/fleet-<state>.html`).
import { componentHtml } from "@maple/views/parity/render"
import { awaitHighlighter } from "@maple/views/lib/highlight"
import { Effect } from "effect"
import { beforeAll, describe, expect, it } from "vitest"
import { fleetLayer, fleetProps, seededFleetCard } from "./fleet-fixtures"
import { FLEET_STATES } from "./fleet-states"

// The setup command is highlighted once the highlighter loads; both renders wait for it, so a
// state never depends on how far its lazy load got.
beforeAll(() => Effect.runPromise(awaitHighlighter))

describe("Fleet card parity", () => {
	it.each(FLEET_STATES)("draws %s", async (name, c) => {
		const html = await componentHtml(seededFleetCard(c), fleetProps(c), fleetLayer(c))
		await expect(html).toMatchFileSnapshot(`__parity__/fleet-${name}.html`)
	})
})
