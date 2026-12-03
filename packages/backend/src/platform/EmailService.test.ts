import { describe, expect, it } from "vitest"
import { senderWithName } from "./EmailService"

describe("senderWithName", () => {
	it("keeps the configured address and swaps the display name", () => {
		expect(senderWithName("Maple <notifications@maple.test>", "Acme")).toBe(
			'"Acme" <notifications@maple.test>',
		)
	})

	it("names a bare address, trimming the space around it", () => {
		expect(senderWithName("notifications@maple.test", "Acme")).toBe('"Acme" <notifications@maple.test>')
		expect(senderWithName("Maple < notifications@maple.test >", "Acme")).toBe(
			'"Acme" <notifications@maple.test>',
		)
	})

	it("keeps a name with a comma one name", () => {
		expect(senderWithName("notifications@maple.test", "Acme, Inc.")).toBe(
			'"Acme, Inc." <notifications@maple.test>',
		)
	})
})
