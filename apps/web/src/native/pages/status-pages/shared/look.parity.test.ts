// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { parityDifference } from "@maple/views/parity/render"
import { describe, expect, it } from "vitest"
import { presetCards } from "../../../../page/status-pages/shared/look"
import { PresetCards } from "./Look"

describe("status page look parity", () => {
	it("the preset cards, each picked, and locked", async () => {
		for (const [selected, isDisabled] of [
			["default", false],
			["midnight", false],
			["paper", true],
		] as const)
			expect(
				await parityDifference(
					(h) => presetCards(h, { selected, isDisabled, onPick: (preset) => preset }),
					(h) => PresetCards(h, { selected, isDisabled, onPick: (preset) => preset }),
				),
			).toBeNull()
	})
})
