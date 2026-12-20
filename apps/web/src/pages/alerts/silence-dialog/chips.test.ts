import { describe, expect, it } from "vitest"
import { nextChips, SILENCE_ENTRY } from "./SilenceDialog"

/** "checkout" picked, "check" typed in the services field. */
const typing = {
	...SILENCE_ENTRY,
	chips: { ...SILENCE_ENTRY.chips, services: ["checkout", "payments"] },
	drafts: { ...SILENCE_ENTRY.drafts, services: "check" },
}
const WITHOUT_CHECKOUT = ["payments"]

describe("silence dialog chips", () => {
	it("picking the matching item from the list keeps it too", () => {
		expect(nextChips(typing, "services", WITHOUT_CHECKOUT, "Picked")).toEqual(["checkout", "payments"])
	})
})
