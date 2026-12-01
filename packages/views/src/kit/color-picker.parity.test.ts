import { describe, expect, it } from "vitest"
import { parityDifference } from "../parity/render"
import { colorPicker } from "../ui/color-picker"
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
				await parityDifference(
					(h) => colorPicker(h, { ...options, onInput: (hex) => hex, onMount: "Mounted" }),
					(h) => ColorPicker(h, { ...options, onInput: (hex) => hex }),
				),
			).toBeNull()
		}
	})
})
