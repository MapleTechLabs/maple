// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each state of the Cloudflare card held to the baseline the Foldkit card drew (`__parity__/cloudflare-<state>.html`).
import { componentHtml } from "@maple/views/parity/render"
import { describe, expect, it } from "vitest"
import { cloudflareLayer, cloudflareProps, seededCloudflareCard } from "./cloudflare-fixtures"
import { CLOUDFLARE_STATES } from "./cloudflare-states"

describe("cloudflare card parity", () => {
	it.each(CLOUDFLARE_STATES)("draws %s", async (name, c) => {
		const html = await componentHtml(seededCloudflareCard(c), cloudflareProps(c), cloudflareLayer(c))
		await expect(html).toMatchFileSnapshot(`__parity__/cloudflare-${name}.html`)
	})
})
