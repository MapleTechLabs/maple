import { describe, expect, it } from "vitest"
import { senderWithName } from "./EmailService"

describe("senderWithName", () => {
	it("keeps the configured address and swaps the display name", () => {
		expect(senderWithName("Maple <notifications@maple.dev>", "Safesight")).toBe(
			"Safesight <notifications@maple.dev>",
		)
	})

	it("names a bare address, trimming the space around it", () => {
		expect(senderWithName("notifications@maple.dev", "Safesight")).toBe(
			"Safesight <notifications@maple.dev>",
		)
		expect(senderWithName("Maple < notifications@maple.dev >", "Safesight")).toBe(
			"Safesight <notifications@maple.dev>",
		)
	})
})
