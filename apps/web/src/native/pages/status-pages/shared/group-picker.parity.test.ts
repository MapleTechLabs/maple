// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { parityDifference } from "@maple/views/parity/render"
import { describe, expect, it } from "vitest"
import { groupPickerField, initGroupPicker } from "../../../../page/status-pages/shared/group-picker"
import { GroupPickerField } from "./GroupPicker"

const GROUPS = ["Core", "Edge"]

describe("status page group picker parity", () => {
	it.each([
		["no group", "", false],
		["a group", "Core", false],
		["a group just typed", "Billing", false],
		["locked", "Core", true],
	] as const)("draws %s", async (_name, current, isDisabled) => {
		expect(
			await parityDifference(
				(h) =>
					groupPickerField(h, {
						picker: initGroupPicker("g"),
						groups: GROUPS,
						current,
						isDisabled,
						toMessage: (message) => message,
					}),
				(h) =>
					GroupPickerField(h, {
						id: "g",
						query: "",
						groups: GROUPS,
						current,
						isDisabled,
						onSearch: (query) => query,
						onPick: (group) => group,
					}),
			),
		).toBeNull()
	})
})
