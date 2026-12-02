// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The header's Cloudflare actions held to the Foldkit baselines (`__parity__/cloudflare-header-<state>.html`).
import { effectUiHtml } from "@maple/views/parity/render"
import * as AsyncData from "@maple/views/data/async-data"
import { describe, expect, it } from "vitest"
import { CloudflareHeaderActions } from "./cloudflare-header"
import { CLOUDFLARE_HEADER_STATES } from "./cloudflare-states"

describe("cloudflare header actions parity", () => {
	it.each(CLOUDFLARE_HEADER_STATES)("draws %s", async (name, c) => {
		const html = await effectUiHtml((h) =>
			h.div.children(
				CloudflareHeaderActions(h, {
					status: { key: null, data: AsyncData.Success({ data: c.status }) },
					isStarting: c.isStarting === true,
					onConnect: "Connect",
					onDisconnect: "Disconnect",
					disconnect: {
						open: c.dialog !== undefined,
						isPending: c.dialog === "pending",
						onClose: "Close",
						onConfirm: "Confirm",
					},
				}),
			),
		)
		await expect(html).toMatchFileSnapshot(`__parity__/cloudflare-header-${name}.html`)
	})
})
