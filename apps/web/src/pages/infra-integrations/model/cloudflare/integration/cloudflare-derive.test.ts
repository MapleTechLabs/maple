import { expect, test } from "vitest"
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
