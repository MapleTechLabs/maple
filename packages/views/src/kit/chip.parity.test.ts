// @effect-diagnostics experimentalApiUsage:off
import { describe, expect, it } from "vitest"
import { parityDifference } from "../parity/render"
import {
	filterChip,
	filterChipItem,
	type FilterChipOptions as FoldkitFilterChipOptions,
} from "../ui/filter-chip"
import { removableChip } from "../ui/removable-chip"
import { FilterChip, FilterChipItem, type FilterChipOptions } from "./FilterChip"
import { RemovableChip } from "./RemovableChip"

describe("removable chip parity", () => {
	it("the label and its remove button", async () => {
		for (const label of ["service.name = checkout", "a very long filter label that truncates"]) {
			expect(
				await parityDifference(
					(h) => removableChip(h, { label, onRemove: "Removed" }),
					(h) => RemovableChip(h, { label, onRemove: "Removed" }),
				),
			).toBeNull()
		}
	})
})

const chipCases: ReadonlyArray<FilterChipOptions<string>> = [
	{ isPressed: false, onClick: "Toggled" },
	{ isPressed: true, onClick: "Toggled", tone: "crit", hasDot: true, count: "12" },
	{ isPressed: false, onClick: "Toggled", tone: "warn", hasDot: true, size: "xs" },
	{ isPressed: true, onClick: "Toggled", className: "ml-2", slot: "tooltip-trigger" },
]

describe("filter chip parity", () => {
	it("pressed and off, with and without dot, count, size and slot", async () => {
		for (const options of chipCases) {
			const foldkit: FoldkitFilterChipOptions<string> = options
			expect(
				await parityDifference(
					(h) => filterChip(h, foldkit, ["Errors"]),
					(h) => FilterChip(h, options, ["Errors"]),
				),
			).toBeNull()
		}
	})

	it("a toggle group item's classes and children", async () => {
		for (const options of [
			{ value: "error", label: "Error", count: 3, tone: "crit" },
			{ value: "all", label: "All", count: 120 },
		] as const) {
			// The group draws the item's classes on its toggle around the item's children.
			expect(
				await parityDifference(
					(h) => {
						const item = filterChipItem(h, options)
						return h.div([h.Class(item.className ?? "")], item.children)
					},
					(h) => {
						const item = FilterChipItem(h, options)
						return h.div.attrs({ class: item.className }).children(item.children)
					},
				),
			).toBeNull()
		}
	})
})
