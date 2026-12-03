import { baselineDifference } from "../parity/baseline"
import { describe, expect, it } from "vitest"
import { ColorPicker } from "./ColorPicker"

describe("color picker parity", () => {
	it("with and without presets and a trigger class", async () => {
		for (const options of [
			{ id: "threshold", value: "#e8872a", label: "Threshold color" },
			{
				id: "series",
				value: "#3b82f6",
				label: "Series color",
				presets: ["#ef4444", "#22c55e", "#3b82f6"],
				className: "size-6",
			},
		]) {
			expect(
				await baselineDifference((h) => ColorPicker(h, { ...options, onInput: (hex) => hex })),
			).toBeNull()
		}
	})
})
