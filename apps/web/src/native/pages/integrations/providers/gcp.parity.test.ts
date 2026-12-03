// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each state of the Google Cloud card, its removal dialogs and its configure wizard, held to the
// baseline the Foldkit card drew (`__parity__/gcp-<state>.html`).
import { componentHtml } from "@maple/views/parity/render"
import { describe, expect, it } from "vitest"
import { gcpLayer, gcpProps, seededGcpCard } from "./gcp-fixtures"
import { GCP_STATES } from "./gcp-states"

describe("Google Cloud card parity", () => {
	it.each(GCP_STATES)("draws %s", async (name, c) => {
		const html = await componentHtml(seededGcpCard(c), gcpProps(), gcpLayer(c))
		await expect(html).toMatchFileSnapshot(`__parity__/gcp-${name}.html`)
	})
})
