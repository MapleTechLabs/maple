// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** `/lab/kit/forms`: the Effect UI kit's form controls, in their sizes and states. */
import { UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { BareInput } from "@maple/views/kit/BareInput"
import { Checkbox } from "@maple/views/kit/Checkbox"
import { ChoiceCard } from "@maple/views/kit/ChoiceCard"
import { ColorPicker } from "@maple/views/kit/ColorPicker"
import { Combobox } from "@maple/views/kit/Combobox"
import { ComboboxView } from "@maple/views/kit/ComboboxView"
import { CompactSearchInput } from "@maple/views/kit/CompactSearchInput"
import {
	Field,
	FieldDescription,
	FieldError,
	FieldInput,
	FieldLabel,
	init as initField,
	stateOf,
} from "@maple/views/kit/Field"
import { Icon } from "@maple/views/kit/Icon"
import { InlineRenameInput } from "@maple/views/kit/InlineRenameInput"
import { Input } from "@maple/views/kit/Input"
import {
	InputGroup,
	InputGroupAddon,
	InputGroupButton,
	InputGroupInput,
	InputGroupText,
} from "@maple/views/kit/InputGroup"
import { Label } from "@maple/views/kit/Label"
import { LockedControl } from "@maple/views/kit/LockedControl"
import { NativeSelect } from "@maple/views/kit/NativeSelect"
import * as OtpField from "@maple/views/kit/OtpField"
import { Radio, RadioGroup } from "@maple/views/kit/RadioGroup"
import { MultiSegmentedSelect, SegmentedSelect } from "@maple/views/kit/SegmentedSelect"
import { Select, type SelectEntry, SelectView } from "@maple/views/kit/Select"
import { Switch } from "@maple/views/kit/Switch"
import { Textarea } from "@maple/views/kit/Textarea"
import { Array as Arr, Option, Schema } from "effect"
import { DEFAULT_THRESHOLD_COLOR } from "../../native/pages/dashboards/widget/update-edits"
import { KitPage, KitRow, KitSection } from "./native-layout"

const INPUT_SIZES = ["sm", "default", "lg"] as const
const ENVIRONMENTS: ReadonlyArray<SelectEntry> = [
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
const RADIOS = [
	{ value: "p50", id: "kit-r-p50", inputId: "kit-r-p50-input" },
	{ value: "p95", id: "kit-r-p95", inputId: "kit-r-p95-input" },
	{ value: "p99", id: "kit-r-p99", inputId: "kit-r-p99-input" },
	{ value: "max", id: "kit-r-max", inputId: "kit-r-max-input", isDisabled: true },
]

const Model = Schema.Struct({
	checks: Schema.Record(Schema.String, Schema.Boolean),
	percentile: Schema.String,
	segment: Schema.String,
	regions: Schema.Array(Schema.String),
	color: Schema.String,
	search: Schema.String,
	plan: Schema.String,
	otp: OtpField.Model,
})
type Model = typeof Model.Type

const Message = UiSchema.TaggedEnum({
	Toggled: { key: Schema.String },
	PickedPercentile: { value: Schema.String },
	PickedSegment: { value: Schema.String },
	ToggledRegion: { value: Schema.String },
	PickedColor: { color: Schema.String },
	TypedSearch: { value: Schema.String },
	PickedPlan: { value: Schema.String },
	EditedOtp: { edit: OtpField.OtpEdit },
	Noop: {},
})
type Message = typeof Message.Type
type H = Html.H<Message>

const isOn = (model: Model, key: string) => model.checks[key] ?? false

const Inputs = (h: H) => [
	KitRow(
		h,
		"sizes",
		Arr.map(INPUT_SIZES, (size) =>
			Input(h, { id: `kit-input-${size}`, size, className: "w-48" }).attr("placeholder", size),
		),
	),
	KitRow(h, "states", [
		Input(h, { id: "kit-input-filled", className: "w-48" }).value("checkout-svc"),
		Input(h, { id: "kit-input-disabled", isDisabled: true, className: "w-48" }).value("Disabled"),
		Input(h, {
			id: "kit-input-invalid",
			className: "w-48",
			fieldState: { isInvalid: true, isDirty: true, isFilled: true, isFocused: false, isTouched: true },
		}).value("not an email"),
		Input(h, { id: "kit-input-search", type: "search", size: "sm", className: "w-40" }).attr(
			"placeholder",
			"Search",
		),
	]),
]

const Textareas = (h: H) =>
	KitRow(h, undefined, [
		Textarea(h, { id: "kit-textarea", className: "max-w-md" })
			.attr("rows", "3")
			.attr("placeholder", "Notes"),
		Textarea(h, { id: "kit-textarea-disabled", isDisabled: true, className: "max-w-md" })
			.attr("rows", "3")
			.value("Read only"),
	])

const InputGroups = (h: H) =>
	KitRow(h, undefined, [
		InputGroup(h, { className: "w-72" }).children(
			InputGroupAddon(h).children(Icon(h, "MagnifierIcon")),
			InputGroupInput(h, { id: "kit-group-q", size: "sm" }).attr("placeholder", "Search spans"),
			InputGroupAddon(h, { align: "inline-end", className: "gap-1" }).children(
				InputGroupText(h, { className: "tabular-nums" }).children("3"),
				InputGroupButton(h, { variant: "outline" }, ["Go"]),
			),
		),
	])

const Fields = (h: H) => {
	const dashboard = { control: "kit-f-c", label: "kit-f-l", error: "kit-f-e", description: "kit-f-d" }
	const webhook = { control: "kit-w-c", label: "kit-w-l", error: "kit-w-e" }
	const fresh = stateOf(initField("Checkout latency"), false)
	const invalid = stateOf({ ...initField(), value: "ftp://hooks", isTouched: true }, true)
	return KitRow(h, undefined, [
		Field(h, { state: fresh, className: "w-72" }).children(
			FieldLabel(h, { ids: dashboard, state: fresh }).children("Dashboard name"),
			FieldInput(h, { ids: dashboard, state: fresh }).value("Checkout latency"),
			FieldDescription(h, { ids: dashboard, state: fresh }).children("Shown in the sidebar."),
		),
		Field(h, { state: invalid, className: "w-72" }).children(
			FieldLabel(h, { ids: webhook, state: invalid }).children("Webhook URL"),
			FieldInput(h, { ids: webhook, state: invalid }).value("ftp://hooks"),
			FieldError(h, { ids: webhook, state: invalid })
				.attr("role", "alert")
				.children("Use an https:// URL"),
		),
	])
}

const Choices = (h: H, model: Model) => [
	KitRow(
		h,
		"checkbox",
		Arr.map(
			[
				["unchecked", "Unchecked", {}],
				["checked", "Checked", {}],
				["indeterminate", "Indeterminate", { isIndeterminate: true }],
				["disabled", "Disabled", { isDisabled: true }],
			] as const,
			([key, text, extra]) =>
				Label(h).children(
					Checkbox(h, {
						id: `kit-cb-${key}`,
						inputId: `kit-cb-${key}-input`,
						isChecked: isOn(model, `cb-${key}`),
						onToggle: Message.Toggled({ key: `cb-${key}` }),
						...extra,
					}),
					text,
				),
		),
	),
	KitRow(h, "radio group", [
		RadioGroup(h, { label: "Percentile", className: "flex gap-4" }).children(
			Arr.flatMap(RADIOS, (item) => [
				Label(h).children(
					...Radio(
						h,
						{
							value: Option.some(model.percentile),
							items: RADIOS,
							onSelect: (value) => Message.PickedPercentile({ value }),
							onMove: (moved) => Message.PickedPercentile({ value: moved.value }),
						},
						item.value,
					),
					item.value,
				),
			]),
		),
	]),
	KitRow(
		h,
		"switch",
		Arr.map(
			[
				["off", "Off", false],
				["on", "On", false],
				["disabled", "Disabled", true],
			] as const,
			([key, text, isDisabled]) =>
				Label(h).children(
					Switch(h, {
						id: `kit-sw-${key}`,
						inputId: `kit-sw-${key}-input`,
						isChecked: isOn(model, `sw-${key}`),
						isDisabled,
						onToggle: Message.Toggled({ key: `sw-${key}` }),
					}),
					text,
				),
		),
	),
]

const NativeSelects = (h: H) =>
	KitRow(h, undefined, [
		NativeSelect(h, { defaultValue: "1h" }, [
			{ _tag: "Option", option: { value: "15m", label: "Last 15 minutes" } },
			{ _tag: "Option", option: { value: "1h", label: "Last hour" } },
			{ _tag: "Option", option: { value: "24h", label: "Last 24 hours" } },
		]),
		NativeSelect(h, { size: "sm", isDisabled: true, defaultValue: "a" }, [
			{ _tag: "Option", option: { value: "a", label: "Disabled" } },
		]),
	])

const SERVICES = ["api", "checkout", "ingest", "worker"]

const Pickers = (h: H) => [
	KitRow(h, "combobox", [
		Combobox(h, {
			props: { id: "kit-combobox", mode: "single", items: SERVICES, selected: ["api"] },
			view: (combobox) => {
				const { field, rest } = ComboboxView(h, combobox, {
					items: SERVICES,
					placeholder: "Service",
					ariaLabel: "Service",
					emptyText: "No service",
					showTrigger: true,
				})
				return h.div.children(field, ...rest)
			},
		}),
	]),
	KitRow(h, "select", [
		Select(h, {
			props: { id: "kit-select", value: "staging", entries: ENVIRONMENTS },
			view: (select) =>
				h.div.children(...SelectView(h, select, { entries: ENVIRONMENTS, ariaLabel: "Environment" })),
		}),
	]),
]

const OTP_SLOTS = [0, 1, 2, 3, 4, 5]

/** Six slots split three and three, as the sign-in and account code fields draw them. */
const Otp = (h: H, model: Model) => {
	const config = { model: model.otp, onEdit: (edit: OtpField.OtpEdit) => Message.EditedOtp({ edit }) }
	return KitRow(h, undefined, [
		h.div.children(
			...OtpField.OtpField(h, config, [
				...Arr.map(OTP_SLOTS.slice(0, 3), (slot) =>
					OtpField.OtpFieldInput(h, config, slot).attr("aria-label", `Digit ${slot + 1} of 6`),
				),
				OtpField.OtpFieldSeparator(h),
				...Arr.map(OTP_SLOTS.slice(3), (slot) =>
					OtpField.OtpFieldInput(h, config, slot).attr("aria-label", `Digit ${slot + 1} of 6`),
				),
			]),
		),
		h.span
			.class("font-mono text-xs text-muted-foreground")
			.children(OtpField.valueOf(model.otp) || "empty"),
	])
}

const ColorPickers = (h: H, model: Model) =>
	KitRow(h, undefined, [
		ColorPicker(h, {
			id: "kit-color",
			value: model.color,
			label: "Threshold color",
			onInput: (color) => Message.PickedColor({ color }),
		}),
		h.span.class("font-mono text-xs text-muted-foreground").children(model.color),
	])

const MoreControls = (h: H, model: Model) => [
	KitRow(h, "segmented", [
		SegmentedSelect(h, {
			value: model.segment,
			onChange: (value) => Message.PickedSegment({ value }),
			ariaLabel: "Monitor type",
			options: [
				{ value: "http", label: "HTTP" },
				{ value: "tcp", label: "TCP" },
				{ value: "browser", label: "Browser" },
			],
		}),
	]),
	KitRow(h, "multi segmented", [
		MultiSegmentedSelect(h, {
			value: model.regions,
			onToggle: (value) => Message.ToggledRegion({ value }),
			options: [
				{ value: "us", label: "US", ariaLabel: "US" },
				{ value: "eu", label: "EU", ariaLabel: "EU" },
				{ value: "ap", label: "AP", ariaLabel: "AP" },
			],
		}),
	]),
	KitRow(h, "compact search", [
		CompactSearchInput(h, {
			value: model.search,
			ariaLabel: "Filter",
			placeholder: "Filter…",
			onInput: (value) => Message.TypedSearch({ value }),
			onClear: Message.TypedSearch({ value: "" }),
		}),
	]),
	KitRow(h, "inline rename / bare", [
		InlineRenameInput(h).value("Checkout board"),
		BareInput(h, { className: "w-40" }).attr("placeholder", "Bare input"),
	]),
	KitRow(
		h,
		"choice card",
		Arr.map(["Startup", "Scale"], (plan) =>
			ChoiceCard(
				h,
				{
					type: "radio",
					name: "kit-plan",
					label: plan,
					isChecked: model.plan === plan,
					onChange: Message.PickedPlan({ value: plan }),
					className: "w-48 p-3",
				},
				[h.span.class("text-sm font-medium").children(plan)],
			),
		),
	),
	KitRow(h, "locked control", [
		LockedControl(
			h,
			"Ask an admin to change this.",
			Input(h, { id: "kit-locked", isDisabled: true }).value("Locked"),
		),
	]),
]

const toggled = (values: ReadonlyArray<string>, value: string) =>
	Arr.contains(values, value) ? Arr.filter(values, (v) => v !== value) : Arr.append(values, value)

export const KitForms = Html.component({ name: "KitFormsLab", model: Model, message: Message }).make({
	init: () => ({
		checks: { "cb-checked": true, "cb-indeterminate": true, "sw-on": true },
		percentile: "p95",
		segment: "http",
		regions: ["eu"],
		color: DEFAULT_THRESHOLD_COLOR,
		search: "",
		plan: "Startup",
		otp: OtpField.init({ id: "kit-otp", length: OTP_SLOTS.length }),
	}),
	update: {
		Toggled: ($, { key }) => ({ ...$.model, checks: { ...$.model.checks, [key]: !isOn($.model, key) } }),
		PickedPercentile: ($, { value }) => ({ ...$.model, percentile: value }),
		PickedSegment: ($, { value }) => ({ ...$.model, segment: value }),
		ToggledRegion: ($, { value }) => ({ ...$.model, regions: toggled($.model.regions, value) }),
		PickedColor: ($, { color }) => ({ ...$.model, color }),
		TypedSearch: ($, { value }) => ({ ...$.model, search: value }),
		PickedPlan: ($, { value }) => ({ ...$.model, plan: value }),
		EditedOtp: ($, { edit }) => {
			const step = OtpField.applyOtpEdit($.model.otp, edit)
			const next = $.evolve({ otp: step.model })
			return Option.match(step.focus, {
				onNone: () => next,
				onSome: (index) => next.run(OtpField.focusOtpSlot($.model.otp.id, index, Message.Noop())),
			})
		},
		Noop: ($) => $.model,
	},
	view: (h, model) =>
		KitPage(
			h,
			{
				title: "Kit: forms",
				description: "Inputs, fields, choices and pickers from the Effect UI kit.",
			},
			[
				KitSection(h, "Input", Inputs(h)),
				KitSection(h, "Textarea", [Textareas(h)]),
				KitSection(h, "Input group", [InputGroups(h)]),
				KitSection(h, "Field", [Fields(h)]),
				KitSection(h, "Checkbox, radio group, switch", Choices(h, model)),
				KitSection(h, "Native select", [NativeSelects(h)]),
				KitSection(h, "Select and combobox", Pickers(h)),
				KitSection(h, "One-time code", [Otp(h, model)]),
				KitSection(h, "Color picker", [ColorPickers(h, model)]),
				KitSection(h, "More controls", MoreControls(h, model)),
			],
		),
})
