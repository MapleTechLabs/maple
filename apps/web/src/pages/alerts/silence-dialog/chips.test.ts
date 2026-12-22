import { Option } from "effect"
import { describe, expect, it } from "vitest"
import { nextChips, nextDraft, SILENCE_ENTRY, unaddedError } from "./SilenceDialog"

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

	it("keeps the typed text when a chip is removed, as the box does", () => {
		expect(nextDraft("staging", "RemovedChip")).toBe("staging")
		expect(nextDraft("staging", "Entered")).toBe("")
	})

	it("names the text a scope box still holds, which a save would leave out", () => {
		const drafts = { ...SILENCE_ENTRY.drafts, environments: " prod " }
		expect(unaddedError({ _tag: "Typed", ...SILENCE_ENTRY.chips }, drafts)).toEqual(
			Option.some('Environments: press Enter to add "prod", or clear it.'),
		)
		expect(unaddedError({ _tag: "Typed", ...SILENCE_ENTRY.chips }, SILENCE_ENTRY.drafts)).toEqual(
			Option.none(),
		)
	})
})
