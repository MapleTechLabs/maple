// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { expectHeld } from "./held"
import { describe, it } from "vitest"
import { GroupPickerField } from "./GroupPicker"

const GROUPS = ["Core", "Edge"]

describe("status page group picker parity", () => {
	it.each([
		["no group", "", false],
		["a group", "Core", false],
		["a group just typed", "Billing", false],
		["locked", "Core", true],
	] as const)("draws %s", async (_name, current, isDisabled) => {
		await expectHeld((h) =>
			GroupPickerField(h, {
				id: "g",
				query: "",
				groups: GROUPS,
				current,
				isDisabled,
				onSearch: (query) => query,
				onPick: (group) => group,
			}),
		)
	})
})
