import { expect, test } from "vitest"
import { effectUiHtml } from "@maple/views/testing/render"
import { DetailView } from "../../../../integrations/providers/cloudflare-board"
import { zoneStatus, type ZoneEntry } from "./cloudflare-derive"

const zone = (over: Partial<ZoneEntry>): ZoneEntry => ({
	key: "z1",
	name: "example.com",
	enabled: false,
	watched: true,
	lastSyncedAt: null,
	lastError: null,
	usage: null,
	...over,
})

test("a zone the poller switched off says why when it knows", () => {
	const removed = "Zone no longer present on the Cloudflare account"
	expect(zoneStatus(zone({ lastError: removed }), true)).toMatchObject({
		kind: "disabled",
		detail: {
			_tag: "Error",
			summary: "This zone was removed from your Cloudflare account.",
			raw: removed,
		},
	})
	expect(zoneStatus(zone({}), true).detail).toEqual({ _tag: "Text", text: "Disabled" })
})

test("the raw error behind Details is reachable by keyboard", async () => {
	const { detail } = zoneStatus(
		zone({ lastError: "Zone no longer present on the Cloudflare account" }),
		true,
	)
	const html = await effectUiHtml((h) =>
		h.div.children(...DetailView(h, detail, { nowMs: 0, timeZone: "UTC" })),
	)
	expect(html).toMatch(/<span(?=[^>]*data-slot="tooltip-trigger")(?=[^>]*tabindex="0")[^>]*>Details/)
})
