// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each state of the Vercel card, its configure dialog and its header slots, held to the baseline the
// Foldkit card drew (`__parity__/vercel-<state>.html`, `__parity__/vercel-header-<state>.html`).
import { componentHtml } from "@maple/views/parity/render"
import { describe, expect, it } from "vitest"
import { seededVercelCard, vercelHeaderHost, vercelLayer, vercelProps } from "./vercel-fixtures"
import { VERCEL_HEADER_STATES, VERCEL_STATES } from "./vercel-states"

describe("Vercel card parity", () => {
	it.each(VERCEL_STATES)("draws %s", async (name, c) => {
		const html = await componentHtml(seededVercelCard(c), vercelProps(c), vercelLayer(c))
		await expect(html).toMatchFileSnapshot(`__parity__/vercel-${name}.html`)
	})

	it.each(VERCEL_HEADER_STATES)("draws the header's %s", async (name, c) => {
		const html = await componentHtml(vercelHeaderHost(c), {}, vercelLayer({ status: { ok: c.status } }))
		await expect(html).toMatchFileSnapshot(`__parity__/vercel-header-${name}.html`)
	})
})
