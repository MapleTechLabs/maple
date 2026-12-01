// @effect-diagnostics experimentalApiUsage:off
import { Array as Arr, String as Str } from "effect"
import { describe, expect, it } from "vitest"
import { parityDifference } from "../../parity/render"
import { filterDescriptionMark, filterSection, singleCheckboxFilter } from "../../ui/filters/filter-section"
import type { Model } from "../../ui/filters/filter-sections"
import { FilterDescriptionMark, FilterSection, SingleCheckboxFilter } from "./FilterSection"

const idle: Model = { remembered: {}, sections: {} }
const state = (isOpen: boolean, isShowingAll = false, search = ""): Model => ({
	remembered: {},
	sections: { Service: { isOpen, isShowingAll, search } },
})
const options = (count: number) =>
	Arr.map(Arr.range(1, count), (i) => ({ name: `svc-${i}`, count: i * 1500 }))

type Config = Readonly<{
	sections?: Model
	options?: ReadonlyArray<{ name: string; count: number }>
	selected?: ReadonlyArray<string>
	excluded?: ReadonlyArray<string>
	isSearchable?: boolean
	triState?: boolean
	withOnly?: boolean
	decorations?: boolean
	showCounts?: boolean
	description?: string
	defaultOpen?: boolean
}>

const CASES: ReadonlyArray<Config> = [
	{},
	{ selected: ["svc-2"] },
	{ options: options(8) },
	{ options: options(8), sections: state(true, true) },
	{ options: options(8), isSearchable: true },
	{ options: options(80), isSearchable: true, sections: state(true, false, "svc") },
	{ options: options(8), isSearchable: true, sections: state(true, false, "zzz") },
	{ excluded: ["svc-1"], triState: true, withOnly: true },
	{ excluded: ["svc-1", "gone"], selected: ["svc-3"], triState: true },
	{ sections: state(false), selected: ["svc-1", "svc-2"], excluded: ["svc-3"] },
	{ defaultOpen: false },
	{ decorations: true, description: "Where it ran", showCounts: false },
	{ options: [], selected: ["kept"] },
]

describe("filter section parity", () => {
	it("each option, state and decoration", async () => {
		for (const c of CASES) {
			const config = {
				title: "Service",
				options: c.options ?? options(3),
				selected: c.selected ?? [],
				excluded: c.excluded,
				isSearchable: c.isSearchable,
				defaultOpen: c.defaultOpen,
				sections: c.sections ?? idle,
				toSectionsMessage: () => "Sections",
				onToggle: (name: string) => `Toggle ${name}`,
				onOnly: c.withOnly === true ? (name: string) => `Only ${name}` : undefined,
				onExclude: c.triState === true ? (name: string) => `Exclude ${name}` : undefined,
				colorOf:
					c.decorations === true
						? (name: string) => (name === "svc-1" ? "#f00" : undefined)
						: undefined,
				getOptionIcon: c.decorations === true ? () => "LayersIcon" as const : undefined,
				getOptionIconColor: c.decorations === true ? () => "#0f0" : undefined,
				getOptionLabel: c.decorations === true ? (name: string) => Str.toUpperCase(name) : undefined,
				getOptionDescription: c.decorations === true ? (name: string) => `About ${name}` : undefined,
				formatCount: c.decorations === true ? (n: number) => `$${n}` : undefined,
				showCounts: c.showCounts,
				description: c.description,
			}
			expect(
				await parityDifference(
					(h) => filterSection(h, config) ?? h.div([], []),
					(h) => FilterSection(h, config) ?? h.div,
				),
			).toBeNull()
		}
	})

	it("an option drawn by the caller in the icon slot", async () => {
		const base = {
			title: "Tag",
			options: options(2),
			selected: [],
			sections: idle,
			toSectionsMessage: () => "Sections",
			onToggle: () => "Toggle",
		}
		expect(
			await parityDifference(
				(h) =>
					filterSection(h, { ...base, renderOptionIcon: () => h.span([h.Class("dot")], []) }) ??
					h.div([], []),
				(h) => FilterSection(h, { ...base, renderOptionIcon: () => h.span.class("dot") }) ?? h.div,
			),
		).toBeNull()
	})

	it("the single checkbox and the description mark", async () => {
		for (const config of [
			{ title: "Errors only", isChecked: false, onToggle: "T" },
			{ title: "Errors only", isChecked: true, onToggle: "T", count: 42_000 },
		]) {
			expect(
				await parityDifference(
					(h) => singleCheckboxFilter(h, config),
					(h) => SingleCheckboxFilter(h, config),
				),
			).toBeNull()
		}
		expect(
			await parityDifference(
				(h) => filterDescriptionMark(h, "Region", "Where it ran"),
				(h) => FilterDescriptionMark(h, "Region", "Where it ran"),
			),
		).toBeNull()
	})
})
