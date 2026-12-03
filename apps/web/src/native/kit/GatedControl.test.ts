import * as Policy from "@maple/domain/policy"
import type { MenuEntry } from "@maple/views/kit/MenuView"
import { describe, expect, test } from "vitest"
import { GatedMenuEntries } from "./GatedControl"

const entries: ReadonlyArray<MenuEntry<never>> = [
	{ _tag: "Item", value: "open", label: "Open rule" },
	{ _tag: "Separator" },
	{ _tag: "Item", value: "toggle", label: "Disable rule" },
]

const member = { grants: Policy.grantsOf(["org:member"]) }
const engineer = { grants: Policy.grantsOf(["org:engineer"]) }

describe("GatedMenuEntries", () => {
	test("a viewer with the permission gets the menu as it was", () => {
		expect(GatedMenuEntries(engineer, "alerts:manage", entries, ["open"])).toEqual(entries)
	})

	test("a viewer without it gets each changing item disabled with who can, and read-only items untouched", () => {
		const [open, separator, toggle] = GatedMenuEntries(member, "alerts:manage", entries, ["open"])
		expect(open).toEqual(entries[0])
		expect(separator).toEqual(entries[1])
		expect(toggle).toMatchObject({
			isDisabled: true,
			tooltip: { content: [Policy.denialFor("alerts:manage").message] },
		})
	})
})
