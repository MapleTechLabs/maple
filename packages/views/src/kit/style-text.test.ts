import { describe, expect, it } from "vitest"
import { styleText } from "./style-text"

describe("styleText", () => {
	it("writes ordinary properties in CSS case and keeps custom property names as they are", () => {
		expect(styleText({ maxWidth: "40%", "--barWidth": "40%", width: "var(--barWidth)" })).toBe(
			"max-width: 40%; --barWidth: 40%; width: var(--barWidth)",
		)
	})
})
