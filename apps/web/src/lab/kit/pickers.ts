import type { Html, HtmlBuilder } from "foldkit/html"
import * as Autocomplete from "@maple/views/ui/autocomplete"
import * as Combobox from "@maple/views/ui/combobox"
import { chipsView, view as comboboxView } from "@maple/views/ui/combobox-view"
import { icon } from "@maple/views/ui/icon"
import * as Select from "@maple/views/ui/select"
import { type SelectEntry, selectedIndexOf, view as selectView } from "@maple/views/ui/select-view"
import { bareInput } from "@maple/views/ui/bare-input"
import { button } from "@maple/views/ui/button"
import * as Checkbox from "@maple/views/ui/checkbox"
import { choiceCard } from "@maple/views/ui/choice-card"
import { compactSearchInput } from "@maple/views/ui/compact-search-input"
import { checkboxCard } from "@maple/views/ui/control-card"
import { inlineRenameInput } from "@maple/views/ui/inline-rename-input"
import { lockedControl } from "@maple/views/ui/locked-control"
import { multiSegmentedSelect } from "@maple/views/ui/segmented-select"
import { splitButtonClass } from "@maple/views/ui/split-button"
import { kitRow } from "./kit-layout"

// apps/web/src/lab/kit/pickers.ts: the select, combobox and autocomplete fixtures shared by the
// forms page (closed) and the overlays page (open), plus the smaller controls the forms page draws.

export const ENVIRONMENT_ENTRIES: ReadonlyArray<SelectEntry> = [
	{
		_tag: "Group",
		label: "Deployed",
		items: [
			{ value: "production", label: "Production" },
			{ value: "staging", label: "Staging" },
		],
	},
	{ _tag: "Separator" },
	{ _tag: "Item", item: { value: "development", label: "Development" } },
]

export const SERVICES = ["api-gateway", "checkout-svc", "payment-svc", "inventory-svc", "notification-svc"]

export const initKitSelect = (id: string, isOpen = false): Select.Model =>
	Select.init(id, {
		value: "staging",
		selectedIndex: selectedIndexOf(ENVIRONMENT_ENTRIES, "staging"),
		isOpen,
	})

export const initKitCombobox = (id: string, isOpen = false): Combobox.Model =>
	Combobox.init(id, "single", { selected: ["payment-svc"], isOpen })

export const initKitComboboxChips = (id: string, isOpen = false): Combobox.Model =>
	Combobox.init(id, "multiple", { selected: ["checkout-svc", "payment-svc"], isOpen })

export const initKitAutocomplete = (id: string, isOpen = false): Combobox.Model =>
	Combobox.init(id, "autocomplete", { isOpen })

type Place = (parts: ReadonlyArray<Html>) => Html

/** `<div className="w-64">` around a field, then its hidden input and portal. */
const sized =
	<M>(h: HtmlBuilder<M>, place: Place) =>
	(parts: Readonly<{ field: Html; rest: ReadonlyArray<Html> }>) =>
		place([h.div([h.Class("w-64")], [parts.field]), ...parts.rest])

export const kitSelect = <M>(
	h: HtmlBuilder<M>,
	model: Select.Model,
	toParentMessage: (message: Select.Message) => M,
	place: Place,
): Html =>
	h.submodel({
		slotId: model.id,
		model,
		view: selectView,
		viewInputs: {
			entries: ENVIRONMENT_ENTRIES,
			ariaLabel: "Environment",
			className: "w-56",
			toView: place,
		},
		toParentMessage,
	})

export const kitCombobox = <M>(
	h: HtmlBuilder<M>,
	model: Combobox.Model,
	toParentMessage: (message: Combobox.Message) => M,
	place: Place,
): Html =>
	h.submodel({
		slotId: model.id,
		model,
		view: comboboxView,
		viewInputs: {
			items: SERVICES,
			ariaLabel: "Service",
			placeholder: "Pick a service",
			emptyText: "No services match",
			startAddon: icon(h, "MagnifierIcon"),
			toView: sized(h, place),
		},
		toParentMessage,
	})

export const kitComboboxChips = <M>(
	h: HtmlBuilder<M>,
	model: Combobox.Model,
	toParentMessage: (message: Combobox.Message) => M,
	place: Place,
): Html =>
	h.submodel({
		slotId: model.id,
		model,
		view: chipsView,
		viewInputs: {
			items: SERVICES,
			ariaLabel: "Services",
			placeholder: "Add a service",
			emptyText: "No services match",
			className: "w-96",
			toView: place,
		},
		toParentMessage,
	})

export const kitAutocomplete = <M>(
	h: HtmlBuilder<M>,
	model: Combobox.Model,
	toParentMessage: (message: Combobox.Message) => M,
	place: Place,
): Html =>
	h.submodel({
		slotId: model.id,
		model,
		view: Autocomplete.view,
		viewInputs: {
			items: SERVICES,
			ariaLabel: "Search services",
			placeholder: "Search services",
			emptyText: "No matches",
			toView: sized(h, place),
		},
		toParentMessage,
	})

const SIGNALS = [
	{ value: "traces", label: "Traces", ariaLabel: "Traces" },
	{ value: "logs", label: "Logs", ariaLabel: "Logs" },
	{ value: "metrics", label: "Metrics", ariaLabel: "Metrics" },
	{ value: "profiles", label: "Profiles", ariaLabel: "Profiles", isDisabled: true },
] as const

/** The smaller form controls, drawn at rest; `noop` answers every interaction. */
export const kitMoreControls = <M>(h: HtmlBuilder<M>, noop: M): ReadonlyArray<Html> => [
	kitRow(h, "multiSegmented", [
		multiSegmentedSelect(h, {
			options: SIGNALS,
			value: ["traces", "metrics"],
			onToggle: () => noop,
			ariaLabel: "Signals",
		}),
	]),
	kitRow(h, "compactSearch", [
		compactSearchInput(h, {
			value: "",
			placeholder: "Filter rows",
			ariaLabel: "Filter rows",
			onInput: () => noop,
			onClear: noop,
		}),
		compactSearchInput(h, {
			value: "checkout",
			ariaLabel: "Filter rows with a value",
			onInput: () => noop,
			onClear: noop,
		}),
	]),
	kitRow(h, "inlineRename / bare", [
		inlineRenameInput(h, { attributes: [h.Value("Checkout latency"), h.AriaLabel("Dashboard name")] }),
		bareInput(h, { attributes: [h.Placeholder("Add a tag"), h.AriaLabel("Tag")] }),
	]),
	kitRow(h, "choiceCard", [
		choiceCard(
			h,
			{
				type: "radio",
				name: "kit-runtime",
				isChecked: true,
				label: "Node",
				onChange: noop,
				className: "w-40 p-3",
			},
			["Node"],
		),
		choiceCard(
			h,
			{
				type: "radio",
				name: "kit-runtime",
				isChecked: false,
				label: "Bun",
				onChange: noop,
				className: "w-40 p-3",
			},
			["Bun"],
		),
		choiceCard(
			h,
			{
				type: "radio",
				name: "kit-runtime",
				isChecked: false,
				isDisabled: true,
				label: "Deno",
				onChange: noop,
				className: "w-40 p-3",
			},
			["Deno"],
		),
	]),
	kitRow(h, "checkboxCard", [
		h.div(
			[h.Class("w-64")],
			[
				checkboxCard(
					h,
					{
						config: {
							model: Checkbox.init(true),
							toParentMessage: () => noop,
							id: "kit-forms-card-check",
							inputId: "kit-forms-card-check-input",
						},
						tone: "primary",
					},
					["Send weekly digest"],
				),
			],
		),
		h.div(
			[h.Class("w-64")],
			[
				checkboxCard(
					h,
					{
						config: {
							model: Checkbox.init(false),
							toParentMessage: () => noop,
							id: "kit-forms-card-uncheck",
							inputId: "kit-forms-card-uncheck-input",
						},
					},
					["Notify on resolve"],
				),
			],
		),
	]),
	kitRow(h, "lockedControl", [
		lockedControl(h, "Only admins can delete", button(h, { isDisabled: true }, ["Delete project"])),
	]),
	kitRow(h, "splitButton", [
		h.div(
			[h.Class("flex")],
			[
				button(h, { className: splitButtonClass("lead") }, ["Deploy"]),
				button(
					h,
					{ size: "icon", className: splitButtonClass("tail"), attributes: [h.AriaLabel("More")] },
					[icon(h, "ChevronDownIcon")],
				),
			],
		),
		h.div(
			[h.Class("flex")],
			[
				button(h, { variant: "outline", className: splitButtonClass("lead", "outline") }, ["Export"]),
				button(
					h,
					{
						variant: "outline",
						size: "icon",
						className: splitButtonClass("tail", "outline"),
						attributes: [h.AriaLabel("More export options")],
					},
					[icon(h, "ChevronDownIcon")],
				),
			],
		),
	]),
]
