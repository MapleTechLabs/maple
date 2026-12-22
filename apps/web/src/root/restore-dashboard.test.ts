import { IsoDateTimeString } from "@maple/primitives"
import { Array as Arr, Schema } from "effect"
import { describe, expect, test } from "vitest"
import { boardWith } from "../pages/dashboards/widget/widget.testing"
import { withRestored } from "./commands"

const now = Schema.decodeSync(IsoDateTimeString)("2026-12-22T12:00:00.000Z")
const group = (id: string) => ({ id, title: id, tabs: [{ id: `${id}-tab`, title: "Tab" }] })
const base = boardWith("markdown", { kind: "static" }, {})
const inGroup = Arr.map(base.widgets, (widget) => ({ ...widget, id: "gone", sectionId: "b", tabId: "b-tab" }))
const section = { group: group("b"), index: 1 }

describe("Undo after a group and its widgets were deleted", () => {
	test("brings the group back where it stood, with its widgets in it", () => {
		const restored = withRestored(
			{ ...base, sections: [group("a"), group("c")] },
			{ widgets: inGroup, section },
			now,
		)
		expect(Arr.map(restored.sections ?? [], ({ id }) => id)).toEqual(["a", "b", "c"])
		expect(restored.widgets).toContainEqual(expect.objectContaining({ id: "gone", sectionId: "b" }))
	})

	test("changes nothing when they are already back", () => {
		const document = { ...base, widgets: inGroup, sections: [group("b")] }
		expect(withRestored(document, { widgets: inGroup, section }, now)).toBe(document)
	})
})
