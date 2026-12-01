// @effect-diagnostics experimentalApiUsage:off
import type { View } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { Array as Arr, Layer, Record as Rec, Schema } from "effect"
import type { Html as FoldkitHtml, HtmlBuilder } from "foldkit/html"
import { describe, expect, it } from "vitest"
import { componentHtml, effectUiHtml, firstDifference, foldkitHtml } from "../parity/render"
import { autocompleteField, view as autocompleteView } from "../ui/autocomplete"
import { init, Message, type Mode, type Model } from "../ui/combobox"
import { comboboxPicker } from "../ui/combobox-picker"
import {
	chipsInput,
	chipsView,
	dismissButton,
	hiddenInput,
	listPopup,
	view as singleView,
} from "../ui/combobox-view"
import { icon } from "../ui/icon"
import { AutocompleteField, AutocompleteView } from "./Autocomplete"
import {
	Combobox,
	comboboxInputAttributes,
	comboboxInputValue,
	comboboxItemAttributes,
	comboboxListAttributes,
	comboboxPickerTriggerAttributes,
	comboboxPortalAttributes,
	type ComboboxPartsState,
	comboboxTriggerAttributes,
	type ComboboxViewParts,
	queryOf,
} from "./Combobox"
import { type ComboboxPickerInputs, ComboboxPickerView } from "./ComboboxPicker"
import {
	ComboboxChipsInput,
	ComboboxChipsView,
	ComboboxHiddenInput,
	ComboboxListPopup,
	ComboboxView,
	type ChipsViewInputs,
	DismissButton,
	type SingleViewInputs,
} from "./ComboboxView"
import { Icon } from "./Icon"
import type { PopupPhase } from "./listbox-popup"

type Attributes = Readonly<Record<string, string | undefined>>

/** A part that sets what the real one sets, without its handlers, ref or mount (none of them is markup). */
const standIn =
	<Tag extends string, Args extends ReadonlyArray<unknown>>(
		attributes: (...args: Args) => Attributes,
	): View.Part<Tag, Args> =>
	(builder, ...args) =>
		Arr.reduce(
			Rec.toEntries(attributes(...args)),
			// An attribute set to `undefined` is not drawn: this only types the start of the chain.
			builder.attr("data-stand-in", undefined),
			(element, [name, value]) => element.attr(name, value),
		)

const standInParts = (state: ComboboxPartsState): ComboboxViewParts => ({
	...state,
	query: queryOf(state),
	input: standIn((options) => ({
		...comboboxInputAttributes(state, options),
		value: comboboxInputValue(state, options),
	})),
	trigger: standIn(() => comboboxTriggerAttributes(state)),
	pickerTrigger: standIn(() => comboboxPickerTriggerAttributes(state)),
	portal: standIn((args) => comboboxPortalAttributes(state, args)),
	frame: standIn(() => ({})),
	list: standIn((options) => comboboxListAttributes(state, options)),
	item: standIn((value, index, slot) => comboboxItemAttributes(state, value, index, slot)),
	removeChip: standIn((_value: string) => ({})),
	clearSelection: standIn(() => ({})),
	clearInput: standIn(() => ({})),
})

const ITEMS = ["checkout-svc", "payment-svc", "cart-svc", "search-api"]

type State = Readonly<{
	id?: string
	mode: Mode
	selected?: ReadonlyArray<string>
	phase?: PopupPhase
	inputValue?: string
	highlighted?: number | null
	side?: "top" | "bottom"
	align?: "start" | "end"
	isUnfiltered?: boolean
	items?: ReadonlyArray<string>
}>

/** The Foldkit Model in the same state: the phase as its open flag and Animation status. */
const foldkitModel = (state: State): Model => {
	const phase = state.phase ?? "closed"
	const isOpen = phase === "starting" || phase === "open"
	const base = init(state.id ?? "services", state.mode, { selected: state.selected ?? [], isOpen })
	return {
		...base,
		inputValue: state.inputValue ?? base.inputValue,
		highlighted: state.highlighted ?? null,
		side: state.side ?? "bottom",
		align: state.align ?? "start",
		animation: {
			...base.animation,
			transitionState:
				phase === "starting" ? "EnterStart" : phase === "ending" ? "LeaveAnimating" : "Idle",
		},
	}
}

const effectUiParts = (state: State): ComboboxViewParts => {
	const base = foldkitModel(state)
	return standInParts({
		id: base.id,
		mode: state.mode,
		items: state.items ?? ITEMS,
		selected: state.selected ?? [],
		isUnfiltered: state.isUnfiltered,
		phase: state.phase ?? "closed",
		generation: 1,
		side: base.side,
		align: base.align,
		inputValue: base.inputValue,
		highlighted: base.highlighted,
	})
}

const parity = async (
	foldkit: (h: HtmlBuilder<Message>) => FoldkitHtml,
	effectUi: (h: Html.H<unknown>) => View.Content<unknown>,
) => firstDifference(await foldkitHtml<Message>(foldkit), await effectUiHtml(effectUi))

describe("combobox pieces parity", () => {
	it("the dismiss button, the chips input and the hidden input", async () => {
		expect(
			await parity(
				(h) => dismissButton(h),
				(h) => DismissButton(h),
			),
		).toBeNull()
		for (const size of ["sm", "default"] as const) {
			expect(
				await parity(
					(h) => chipsInput(h, { size, className: "w-full", attributes: [] }),
					(h) => ComboboxChipsInput(h, { size, className: "w-full" }),
				),
			).toBeNull()
		}
		for (const state of [
			{ mode: "single", selected: ["cart-svc"] },
			{ mode: "multiple", selected: ["cart-svc"] },
			{ mode: "autocomplete", inputValue: "pay" },
		] as const) {
			expect(
				await parity(
					(h) => hiddenInput(h, foldkitModel(state)),
					(h) => ComboboxHiddenInput(h, effectUiParts(state)),
				),
			).toBeNull()
		}
	})

	it("the list popup's own options: a nested list, positioner classes, a trigger's header and footer", async () => {
		const state: State = { mode: "single", phase: "open", highlighted: 1, side: "top", align: "end" }
		expect(
			await parity(
				(h) =>
					listPopup(h, foldkitModel(state), {
						slot: "combobox",
						items: ITEMS,
						emptyText: "None",
						anchorSelector: "#anchor",
						className: "w-80",
						positionerClassName: "z-60",
						listClassName: "p-1",
						itemClassName: (value) => (value === "cart-svc" ? "font-semibold" : undefined),
						nestedIn: "filters-popover",
						isPrefiltered: true,
						trigger: {
							returnFocusId: "services-trigger",
							header: h.div([], ["Search"]),
							footer: [h.div([], ["Footer"])],
							sideOffset: 8,
						},
					}),
				(h) =>
					ComboboxListPopup(h, effectUiParts(state), {
						slot: "combobox",
						items: ITEMS,
						emptyText: "None",
						anchorSelector: "#anchor",
						className: "w-80",
						positionerClassName: "z-60",
						listClassName: "p-1",
						itemClassName: (value) => (value === "cart-svc" ? "font-semibold" : undefined),
						nestedIn: "filters-popover",
						isPrefiltered: true,
						trigger: {
							returnFocusId: "services-trigger",
							header: h.div.children("Search"),
							footer: [h.div.children("Footer")],
							sideOffset: 8,
						},
					}),
			),
		).toBeNull()
	})
})

/** The plain options a chips case sets on both sides. */
type ChipsOptions = Readonly<{
	emptyText?: string
	isDisabled?: boolean
	size?: "sm" | "default"
	isUnfiltered?: boolean
	ariaLabel?: string
	ariaLabelledBy?: string
	ariaDescribedBy?: string
}>

const chipsParity = (
	state: State,
	options: ChipsOptions,
	foldkitParts: (h: HtmlBuilder<Message>) => Partial<Parameters<typeof chipsView>[1]>,
	effectUiParts_: (h: Html.H<unknown>) => Partial<ChipsViewInputs<unknown>>,
) => {
	const items = state.items ?? ITEMS
	return parity(
		(h) =>
			chipsView(
				foldkitModel(state),
				{
					items,
					placeholder: "Add a service",
					...options,
					...foldkitParts(h),
					toView: (parts) => h.div([], parts),
				},
				h,
			),
		(h) =>
			h.div.children(
				ComboboxChipsView(h, effectUiParts(state), {
					items,
					placeholder: "Add a service",
					...options,
					...effectUiParts_(h),
				}),
			),
	)
}

const NAMES = new Map([
	["user_ada", "Ada Lovelace"],
	["user_ada2", "Ada Lovelace"],
	["user_bob", "Bob"],
])

describe("combobox chips parity", () => {
	it("the selection as chips and the list, across states and options", async () => {
		const cases: ReadonlyArray<readonly [State, ChipsOptions]> = [
			[{ mode: "multiple" }, { ariaLabel: "Services" }],
			[{ mode: "multiple", selected: ["checkout-svc", "payment-svc"] }, { emptyText: "No services" }],
			[
				{
					mode: "multiple",
					selected: ["checkout-svc"],
					phase: "open",
					inputValue: "svc",
					highlighted: 1,
				},
				{ emptyText: "No services", ariaLabel: "Services" },
			],
			[{ mode: "multiple", phase: "open", inputValue: "zzz" }, { emptyText: "No services" }],
			// No Empty line and nothing to list: the field reads closed.
			[{ mode: "multiple", phase: "open", inputValue: "zzz" }, {}],
			[
				{ mode: "multiple", selected: ["cart-svc"] },
				{ isDisabled: true, size: "sm", ariaLabelledBy: "label-id", ariaDescribedBy: "help-id" },
			],
			[
				{ mode: "multiple", phase: "open", inputValue: "pay", isUnfiltered: true },
				{ isUnfiltered: true, emptyText: "No match" },
			],
			[{ mode: "multiple", phase: "starting" }, { emptyText: "None" }],
			[{ mode: "multiple", phase: "ending", selected: ["cart-svc"] }, { emptyText: "None" }],
		]
		for (const [state, options] of cases) {
			expect(
				await chipsParity(
					state,
					options,
					() => ({}),
					() => ({}),
				),
			).toBeNull()
		}
	})

	it("chip labels, leading media and rendered items", async () => {
		const state: State = {
			mode: "multiple",
			selected: ["user_ada", "user_ada2", "user_bob"],
			items: ["user_ada", "user_bob"],
			phase: "open",
		}
		expect(
			await chipsParity(
				state,
				{ emptyText: "Nobody" },
				() => ({
					chipLabel: (value) => NAMES.get(value) ?? value,
					chipLeading: (hh, value) => hh.img([hh.Alt(value)]),
					renderItem: (hh, value) => [hh.b([], [value])],
				}),
				(h) => ({
					chipLabel: (value) => NAMES.get(value) ?? value,
					chipLeading: (value) => h.img.attrs({ alt: value }),
					renderItem: (value) => [h.b.children(value)],
				}),
			),
		).toBeNull()
	})
})

/** The plain options a single combobox case sets on both sides. */
type SingleOptions = Readonly<{
	size?: "sm" | "default"
	showTrigger?: boolean
	anchorsInput?: boolean
	className?: string
	isUnfiltered?: boolean
}>

const singleParity = (
	state: State,
	options: SingleOptions,
	foldkitParts: (h: HtmlBuilder<Message>) => Partial<Parameters<typeof singleView>[1]>,
	effectUiParts_: (h: Html.H<unknown>) => Partial<SingleViewInputs<unknown>>,
) =>
	parity(
		(h) =>
			singleView(
				foldkitModel(state),
				{
					items: ITEMS,
					ariaLabel: "Service",
					placeholder: "Pick a service",
					emptyText: "No services",
					...options,
					...foldkitParts(h),
					toView: ({ field, rest }) => h.div([], [h.div([h.Class("w-64")], [field]), ...rest]),
				},
				h,
			),
		(h) => {
			const parts = ComboboxView(h, effectUiParts(state), {
				items: ITEMS,
				ariaLabel: "Service",
				placeholder: "Pick a service",
				emptyText: "No services",
				...options,
				...effectUiParts_(h),
			})
			return h.div.children(h.div.class("w-64").children(parts.field), parts.rest)
		},
	)

describe("combobox single parity", () => {
	it("the input group, its trigger and the list, across states and options", async () => {
		const cases: ReadonlyArray<readonly [State, SingleOptions]> = [
			[{ mode: "single", selected: ["cart-svc"] }, {}],
			[{ mode: "single", selected: ["cart-svc"], phase: "open", highlighted: 2 }, {}],
			[
				{ mode: "single", selected: ["cart-svc"], phase: "open", inputValue: "pay" },
				{ size: "sm", showTrigger: false, anchorsInput: true, className: "w-48" },
			],
			[{ mode: "single", phase: "open", inputValue: "nothing" }, {}],
			[{ mode: "single", phase: "open", inputValue: "x", isUnfiltered: true }, { isUnfiltered: true }],
			[{ mode: "single", phase: "starting" }, {}],
			[{ mode: "single", phase: "ending", selected: ["search-api"] }, {}],
		]
		for (const [state, options] of cases) {
			expect(
				await singleParity(
					state,
					options,
					() => ({}),
					() => ({}),
				),
			).toBeNull()
		}
	})

	it("a start addon and rendered items", async () => {
		expect(
			await singleParity(
				{ mode: "single", phase: "open", inputValue: "svc", highlighted: 0 },
				{},
				(h) => ({ startAddon: icon(h, "BoltIcon"), renderItem: (value) => [h.i([], [value])] }),
				(h) => ({ startAddon: Icon(h, "BoltIcon"), renderItem: (value) => [h.i.children(value)] }),
			),
		).toBeNull()
	})
})

describe("autocomplete parity", () => {
	it("the field across its options", async () => {
		const cases = [
			{ state: { mode: "autocomplete" }, options: {} },
			{
				state: { mode: "autocomplete", phase: "open", inputValue: "pay" },
				options: {
					size: "lg",
					className: "h-10",
					hasStartAddon: false,
					onClear: Message.ClearedSelection(),
				},
			},
			{
				state: { mode: "autocomplete", phase: "open", inputValue: "x" },
				options: { isInline: true, isListEmpty: true },
			},
			{
				state: { mode: "autocomplete", phase: "open" },
				options: {
					isInline: true,
					hasDismissButton: true,
					ariaLabel: "Search",
					placeholder: "Search",
				},
			},
		] as const
		for (const c of cases) {
			expect(
				await parity(
					(h) =>
						autocompleteField(
							h,
							foldkitModel(c.state),
							{ items: ITEMS, ...c.options },
							(message) => message,
						),
					(h) => AutocompleteField(h, effectUiParts(c.state), c.options),
				),
			).toBeNull()
		}
	})

	it("the view, closed and open, with its clear button", async () => {
		for (const state of [
			{ mode: "autocomplete" },
			{ mode: "autocomplete", phase: "open", inputValue: "svc", highlighted: 0 },
			{ mode: "autocomplete", phase: "open", inputValue: "zzz" },
		] as const) {
			for (const hasClear of [false, true]) {
				expect(
					await parity(
						(h) =>
							autocompleteView(
								foldkitModel(state),
								{
									items: ITEMS,
									ariaLabel: "Search",
									placeholder: "Search",
									emptyText: "Nothing",
									hasClear,
									toView: ({ field, rest }) => h.div([], [field, ...rest]),
								},
								h,
							),
						(h) => {
							const parts = AutocompleteView(h, effectUiParts(state), {
								items: ITEMS,
								ariaLabel: "Search",
								placeholder: "Search",
								emptyText: "Nothing",
								hasClear,
							})
							return h.div.children(parts.field, parts.rest)
						},
					),
				).toBeNull()
			}
		}
	})
})

/** The plain options a picker case sets on both sides. */
type PickerOptions = Readonly<{
	tooltip?: string
	isPlaceholder?: boolean
	triggerSize?: "sm" | "default"
	triggerClassName?: string
	popupWidth?: "fixed" | "trigger"
}>

const pickerParity = (
	state: State,
	options: PickerOptions,
	foldkitParts: (h: HtmlBuilder<Message>) => Partial<Parameters<typeof comboboxPicker>[1]>,
	effectUiParts_: (h: Html.H<unknown>) => Partial<ComboboxPickerInputs<unknown>>,
) => {
	const items = state.items ?? ITEMS
	const picker: State = { ...state, isUnfiltered: true }
	const label = state.selected?.[0] ?? "Pick a service"
	return parity(
		(h) =>
			comboboxPicker(
				foldkitModel(picker),
				{
					items,
					ariaLabel: "service",
					searchPlaceholder: "Search services",
					emptyText: "No services",
					trigger: [label],
					...options,
					...foldkitParts(h),
					toView: (parts) => h.div([], parts),
				},
				h,
			),
		(h) =>
			h.div.children(
				ComboboxPickerView(h, effectUiParts(picker), {
					items,
					ariaLabel: "service",
					searchPlaceholder: "Search services",
					emptyText: "No services",
					trigger: [label],
					...options,
					...effectUiParts_(h),
				}),
			),
	)
}

describe("combobox picker parity", () => {
	it("the trigger and its searchable list, across states and options", async () => {
		const cases: ReadonlyArray<readonly [State, PickerOptions]> = [
			[{ mode: "single", selected: ["cart-svc"] }, { tooltip: "cart-svc (production)" }],
			[{ mode: "single" }, { isPlaceholder: true, triggerSize: "sm", triggerClassName: "w-40" }],
			[
				{ mode: "single", selected: ["cart-svc"], phase: "open", inputValue: "", highlighted: 2 },
				{ tooltip: "hidden while open", popupWidth: "trigger" },
			],
			[{ mode: "single", phase: "open", inputValue: "zz", items: [] }, {}],
			[{ mode: "single", phase: "ending", selected: ["cart-svc"] }, {}],
		]
		for (const [state, options] of cases) {
			expect(
				await pickerParity(
					state,
					options,
					() => ({}),
					() => ({}),
				),
			).toBeNull()
		}
	})

	it("rendered items with their own classes", async () => {
		expect(
			await pickerParity(
				{ mode: "single", phase: "open", inputValue: "pa", items: ["payment-svc"], highlighted: 0 },
				{},
				() => ({ renderItem: (hh, value) => [hh.b([], [value])], itemClassName: () => "italic" }),
				(h) => ({ renderItem: (value) => [h.b.children(value)], itemClassName: () => "italic" }),
			),
		).toBeNull()
	})
})

const HostProps = Schema.Struct({
	mode: Schema.Literals(["single", "multiple", "picker"]),
	initialOpen: Schema.Boolean,
})

/** The real headless `Combobox` drawn by each view, as a page places it. */
const Host = Html.component({
	name: "ComboboxHost",
	props: HostProps,
	model: Schema.Struct({}),
	message: Schema.Never,
}).make({
	init: () => ({}),
	update: ($) => $.model,
	view: (h) => {
		const { mode, initialOpen } = h.props
		const selected = mode === "multiple" ? ["checkout-svc"] : ["cart-svc"]
		return Combobox(h, {
			props: {
				id: "services",
				mode: mode === "multiple" ? "multiple" : "single",
				items: ITEMS,
				selected,
				initialOpen,
				isUnfiltered: mode === "picker" ? true : undefined,
			},
			view: (combobox) => {
				switch (mode) {
					case "multiple":
						return h.div.children(
							ComboboxChipsView(h, combobox, {
								items: ITEMS,
								ariaLabel: "Services",
								placeholder: "Add",
								emptyText: "None",
							}),
						)
					case "single": {
						const parts = ComboboxView(h, combobox, {
							items: ITEMS,
							ariaLabel: "Service",
							placeholder: "Pick",
							emptyText: "None",
						})
						return h.div.children(parts.field, parts.rest)
					}
					case "picker":
						return h.div.children(
							ComboboxPickerView(h, combobox, {
								items: ITEMS,
								ariaLabel: "service",
								searchPlaceholder: "Search",
								emptyText: "None",
								trigger: ["cart-svc"],
							}),
						)
				}
			},
		})
	},
})

describe("combobox parts parity", () => {
	it("the real component's parts in each view, closed and opened at mount", async () => {
		for (const initialOpen of [false, true]) {
			const multiple = init("services", "multiple", { selected: ["checkout-svc"], isOpen: initialOpen })
			const single = init("services", "single", { selected: ["cart-svc"], isOpen: initialOpen })
			const views: ReadonlyArray<readonly ["single" | "multiple" | "picker", Promise<string>]> = [
				[
					"multiple",
					foldkitHtml<Message>((h) =>
						chipsView(
							multiple,
							{
								items: ITEMS,
								ariaLabel: "Services",
								placeholder: "Add",
								emptyText: "None",
								toView: (parts) => h.div([], parts),
							},
							h,
						),
					),
				],
				[
					"single",
					foldkitHtml<Message>((h) =>
						singleView(
							single,
							{
								items: ITEMS,
								ariaLabel: "Service",
								placeholder: "Pick",
								emptyText: "None",
								toView: ({ field, rest }) => h.div([], [field, ...rest]),
							},
							h,
						),
					),
				],
				[
					"picker",
					foldkitHtml<Message>((h) =>
						comboboxPicker(
							single,
							{
								items: ITEMS,
								ariaLabel: "service",
								searchPlaceholder: "Search",
								emptyText: "None",
								trigger: ["cart-svc"],
								toView: (parts) => h.div([], parts),
							},
							h,
						),
					),
				],
			]
			for (const [mode, want] of views) {
				expect(await componentHtml(Host, { mode, initialOpen }, Layer.empty)).toBe(await want)
			}
		}
	})
})
