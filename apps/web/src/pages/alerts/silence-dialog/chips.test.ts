// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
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
	it("Enter on typed text that matches a picked chip keeps it: typed text only ever adds", () => {
		expect(nextChips(typing, "services", WITHOUT_CHECKOUT, "Entered")).toEqual(["checkout", "payments"])
	})

	it("picking the matching item from the list keeps it too", () => {
		expect(nextChips(typing, "services", WITHOUT_CHECKOUT, "Picked")).toEqual(["checkout", "payments"])
	})

	it("a chip's remove button removes it, even while the typed text matches it", () => {
		expect(nextChips(typing, "services", WITHOUT_CHECKOUT, "RemovedChip")).toEqual(["payments"])
	})

	it("the clear button empties the field whatever is typed", () => {
		expect(nextChips(typing, "services", [], "Cleared")).toEqual([])
	})
})
