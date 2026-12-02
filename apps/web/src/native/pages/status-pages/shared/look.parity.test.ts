// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { expectHeld } from "./held"
import { describe, it } from "vitest"
import { PresetCards } from "./Look"

describe("status page look parity", () => {
	it("the preset cards, each picked, and locked", async () => {
		for (const [selected, isDisabled] of [
			["default", false],
			["midnight", false],
			["paper", true],
		] as const)
			await expectHeld((h) => PresetCards(h, { selected, isDisabled, onPick: (preset) => preset }))
	})
})
