// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each state's HTML is held to the baseline the Foldkit Cloudflare list drew (`__parity__/<state>.html`).
import { componentHtml } from "@maple/views/parity/render"
import { describe, expect, it } from "vitest"
import { CloudflareListPageNoDeps } from "./CloudflareListPage"
import { CLOUDFLARE_STATES } from "./fixture-data"
import { cloudflareFixtureLayer, cloudflareFixtureProps } from "./fixtures"

describe("cloudflare list parity", () => {
	it.each(CLOUDFLARE_STATES)("draws %s as the Foldkit page did", async (name, answers) => {
		const html = await componentHtml(
			CloudflareListPageNoDeps,
			cloudflareFixtureProps("org_acme", answers.search ?? {}),
			cloudflareFixtureLayer(answers),
		)
		await expect(html).toMatchFileSnapshot(`__parity__/${name}.html`)
	})
})
