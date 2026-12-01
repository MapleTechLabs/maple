// @effect-diagnostics experimentalApiUsage:off
import { Component, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator } from "@effect/ui/testing"
import { Array as Arr, Effect, Schema, type Scope } from "effect"
import { assert, describe, it } from "vitest"
import { FilterSection } from "./FilterSection"
import {
	FilterSectionsMessage,
	FilterSectionsModel,
	initFilterSections,
	SaveRememberedFilterSection,
	updateFilterSections,
	withRemembered,
} from "./FilterSections"
import { RangeFilterSection } from "./RangeFilterSection"
import { RangeHistogramEvent, TrackRangeHistogram } from "./RangeHistogram"

/** Runs a scene in its own scope; its steps throw on a failed check, so a resolved run is a passed one. */
const expectSteps = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const { role, placeholder } = HtmlLocator
const text = Locator.text

const RailMessage = UiSchema.TaggedEnum({
	CompletedReadRemembered: { remembered: Schema.Record(Schema.String, Schema.Boolean) },
	GotSections: { message: FilterSectionsMessage },
	ToggledValue: { name: Schema.String },
	ExcludedValue: { name: Schema.String },
	OnlyValue: { name: Schema.String },
	ChangedDraft: { min: Schema.String, max: Schema.String },
	CommittedDraft: {},
	AppliedRange: { min: Schema.UndefinedOr(Schema.Number), max: Schema.UndefinedOr(Schema.Number) },
	GotHistogram: { event: RangeHistogramEvent },
})

const LABELS = new Map([["grp_1", "Acme Inc."]])

/** A page that owns the sections, its selection and the range draft, as a filter rail's page does. */
const Rail = Html.component({
	name: "FilterRail",
	props: Schema.Struct({ optionCount: Schema.Number, hasHistogram: Schema.optional(Schema.Boolean) }),
	model: Schema.Struct({
		sections: FilterSectionsModel,
		selected: Schema.Array(Schema.String),
		excluded: Schema.Array(Schema.String),
		draft: Schema.Struct({ min: Schema.String, max: Schema.String }),
		committed: Schema.String,
		range: Schema.Struct({
			min: Schema.UndefinedOr(Schema.Number),
			max: Schema.UndefinedOr(Schema.Number),
		}),
		hover: Schema.UndefinedOr(Schema.Number),
		drag: Schema.UndefinedOr(Schema.Number),
	}),
	message: RailMessage,
}).make({
	init: () => ({
		sections: initFilterSections(),
		selected: [],
		excluded: [],
		draft: { min: "", max: "" },
		committed: "",
		range: { min: undefined, max: undefined },
		hover: undefined,
		drag: undefined,
	}),
	update: {
		CompletedReadRemembered: ($, { remembered }) =>
			$.evolve({ sections: withRemembered($.model.sections, remembered) }),
		GotSections: ($, { message }) => {
			const next = updateFilterSections($.model.sections, message)
			return $.evolve({ sections: next.model }).run(...next.commands)
		},
		ToggledValue: ($, { name }) =>
			$.evolve({
				selected: $.model.selected.includes(name)
					? Arr.filter($.model.selected, (value) => value !== name)
					: [...$.model.selected, name],
			}),
		ExcludedValue: ($, { name }) => $.evolve({ excluded: [...$.model.excluded, name] }),
		OnlyValue: ($, { name }) => $.evolve({ selected: [name] }),
		ChangedDraft: ($, draft) => $.evolve({ draft: { min: draft.min, max: draft.max } }),
		CommittedDraft: ($) => $.evolve({ committed: `${$.model.draft.min}-${$.model.draft.max}` }),
		AppliedRange: ($, { min, max }) => $.evolve({ range: { min, max } }),
		GotHistogram: ($, { event }) =>
			RangeHistogramEvent.match(event, {
				PointedHistogramBar: ({ index, dragStart }) => $.evolve({ hover: index, drag: dragStart }),
				LeftHistogram: () => $.evolve({ hover: undefined }),
				SelectedHistogramRange: ({ min, max }) =>
					$.evolve({ range: { min, max }, hover: undefined, drag: undefined }),
			}),
	},
	view: (h, model) =>
		h.div.children(
			h.p
				.attr("role", "status")
				.children(`selected ${Arr.join(model.selected, ",")}; committed ${model.committed}`),
			FilterSection(h, {
				title: "Group",
				options:
					h.props.optionCount === 0
						? []
						: Arr.makeBy(h.props.optionCount, (i) => ({ name: `grp_${i + 1}`, count: i + 1 })),
				selected: model.selected,
				excluded: model.excluded,
				isSearchable: true,
				sections: model.sections,
				toSectionsMessage: (message) => RailMessage.GotSections({ message }),
				onToggle: (name) => RailMessage.ToggledValue({ name }),
				onExclude: (name) => RailMessage.ExcludedValue({ name }),
				onOnly: (name) => RailMessage.OnlyValue({ name }),
				getOptionLabel: (name) => LABELS.get(name) ?? name,
			}) ?? h.p.children("No group section"),
			RangeFilterSection(h, {
				title: "Duration",
				unit: "ms",
				histogram:
					h.props.hasHistogram !== true
						? undefined
						: [
								{ from: 1, to: 2, count: 3 },
								{ from: 2, to: 4, count: 9 },
								{ from: 4, to: 8, count: 1 },
							],
				histogramHover: model.hover,
				histogramDrag: model.drag,
				onHistogram: (event) => RailMessage.GotHistogram({ event }),
				minValue: model.range.min,
				maxValue: model.range.max,
				draft: model.draft,
				presets: [{ key: "p50", label: "> p50", value: "120ms", min: 120 }],
				ids: { panel: "duration-panel", min: "duration-min", max: "duration-max" },
				sections: model.sections,
				toSectionsMessage: (message) => RailMessage.GotSections({ message }),
				onDraftChange: (min, max) => RailMessage.ChangedDraft({ min, max }),
				onCommitDraft: RailMessage.CommittedDraft(),
				onApply: (min, max) => RailMessage.AppliedRange({ min, max }),
			}),
		),
})

const status = role("status")

describe("filter section", () => {
	it("the search finds an option by the label it shows and by its value", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* HtmlScene.make(Rail, { optionCount: 8 })
				s.type(placeholder("Search group…"), "acme")
					.expect(text("Acme Inc."))
					.toExist()
					.expect(text("grp_2"))
					.toBeAbsent()
					.type(placeholder("Search group…"), "grp_2")
					.expect(text("grp_2"))
					.toExist()
					.expect(text("Acme Inc."))
					.toBeAbsent()
			}),
		))

	it("leaves the search box out while every value fits, and shows more on request", () =>
		expectSteps(
			Effect.gen(function* () {
				const fits = yield* HtmlScene.make(Rail, { optionCount: 5 })
				fits.expect(placeholder("Search group…")).toBeAbsent()
				const long = yield* HtmlScene.make(Rail, { optionCount: 8 })
				long.expect(placeholder("Search group…"))
					.toExist()
					.expect(text("grp_7"))
					.toBeAbsent()
					.click(role("button", { name: "Show 3 more" }))
					.expect(text("grp_7"))
					.toExist()
					.click(role("button", { name: "Show less" }))
					.expect(text("grp_7"))
					.toBeAbsent()
			}),
		))

	it("a checkbox includes its value, Exclude excludes it, and closing the section remembers it", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* HtmlScene.make(Rail, { optionCount: 3 })
				s.click(role("checkbox", { name: "grp_2" }))
					.expect(status)
					.toHaveText(/selected grp_2;/)
					.click(role("button", { name: "Exclude grp_3" }))
					.expect(role("checkbox", { name: "grp_3" }))
					.toHaveAttribute("aria-checked", "mixed")
					.click(role("button", { name: "Group" }))
				assert.deepStrictEqual(
					Arr.map(s.pending, (run) => run.command.name),
					[SaveRememberedFilterSection.name],
				)
				s.resolve(SaveRememberedFilterSection, Component.noop)
				s.expect(role("checkbox", { name: "grp_2" }))
					.toBeAbsent()
					.expect(role("button", { name: /^Group/ }))
					.toHaveAttribute("aria-expanded", "false")
			}),
		))

	it("Only shows just that value", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* HtmlScene.make(Rail, { optionCount: 3 })
				s.click(role("checkbox", { name: "grp_2" }))
					.click(role("button", { name: "Show only grp_3" }))
					.expect(status)
					.toHaveText(/selected grp_3;/)
			}),
		))

	it("an empty section draws nothing", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* HtmlScene.make(Rail, { optionCount: 0 })
				s.expect(text("No group section")).toExist()
			}),
		))
})

describe("range filter", () => {
	it("typing drafts the bounds, Enter and blur commit them, a preset applies at once", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* HtmlScene.make(Rail, { optionCount: 0 })
				const min = role("textbox", { name: "Minimum duration (milliseconds)" })
				s.type(min, "250")
					.keydown(min, "Enter")
					.expect(status)
					.toHaveText(/committed 250-$/)
					.type(role("textbox", { name: "Maximum duration (milliseconds)" }), "2s")
					.blur(role("textbox", { name: "Maximum duration (milliseconds)" }))
					.expect(status)
					.toHaveText(/committed 250-2s$/)
					.click(role("button", { name: /> p50/ }))
					.expect(role("button", { name: /> p50/ }))
					.toHaveAttribute("aria-pressed", "true")
					.click(role("button", { name: /> p50/ }))
					.expect(role("button", { name: /> p50/ }))
					.toHaveAttribute("aria-pressed", "false")
			}),
		))

	it("the clear button on a closed section's header clears the range and leaves it closed", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* HtmlScene.make(Rail, { optionCount: 0 })
				const trigger = role("button", { name: /^Duration/ })
				// A control inside the trigger button is not in the accessibility tree: found by its label.
				const clear = Locator.attr("aria-label", "Clear duration filter")
				s.click(role("button", { name: /> p50/ }))
					.click(trigger)
					.expectExact(SaveRememberedFilterSection.make({ key: "Duration", isOpen: false }))
					.resolve(SaveRememberedFilterSection, Component.noop)
					.expect(trigger)
					.toHaveAttribute("aria-expanded", "false")
					.click(clear)
					.expect(clear)
					.toBeAbsent()
					.expect(trigger)
					.toHaveAttribute("aria-expanded", "false")
			}),
		))

	it.each(["Enter", " "])("the clear button answers %j like a button", (key) =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* HtmlScene.make(Rail, { optionCount: 0 })
				const trigger = role("button", { name: /^Duration/ })
				const clear = Locator.attr("aria-label", "Clear duration filter")
				s.click(role("button", { name: /> p50/ }))
					.click(trigger)
					.expectExact(SaveRememberedFilterSection.make({ key: "Duration", isOpen: false }))
					.resolve(SaveRememberedFilterSection, Component.noop)
					.keydown(clear, key)
					.expect(clear)
					.toBeAbsent()
					.expect(trigger)
					.toHaveAttribute("aria-expanded", "false")
			}),
		),
	)

	it("the histogram's pointer reports name the hovered bucket and a drag selects a range", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* HtmlScene.make(Rail, { optionCount: 0, hasHistogram: true })
				s.expectMount(
					TrackRangeHistogram({
						bounds: [
							{ from: 1, to: 2, unbounded: false },
							{ from: 2, to: 4, unbounded: false },
							{ from: 4, to: 8, unbounded: false },
						],
						isCount: false,
					}),
				)
					.expect(text("13 sessions"))
					.toExist()
					.mounted(
						TrackRangeHistogram,
						RangeHistogramEvent.PointedHistogramBar({ index: 1, dragStart: 0 }),
					)
					.expect(text("2.0ms – 4.0ms"))
					.toExist()
					.mounted(
						TrackRangeHistogram,
						RangeHistogramEvent.SelectedHistogramRange({ min: 1, max: 4 }),
					)
					.expect(text("13 sessions"))
					.toExist()
					.expect(role("button", { name: "Clear" }))
					.toExist()
			}),
		))
})
