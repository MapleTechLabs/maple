// @effect-diagnostics experimentalApiUsage:off
import { UiSchema } from "@effect/ui"
import { Html, HtmlCommand } from "@effect/ui/html"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator } from "@effect/ui/testing"
import { Array as Arr, Effect, Option, Schema, type Scope } from "effect"
import { assert, describe, expect, it } from "vitest"
import { Checkbox, labelId as checkboxLabelId } from "./Checkbox"
import { ChoiceCard } from "./ChoiceCard"
import { CompactSearchInput } from "./CompactSearchInput"
import * as FieldKit from "./Field"
import { Input } from "./Input"
import { Label } from "./Label"
import { NativeSelect, nativeOption } from "./NativeSelect"
import * as Otp from "./OtpField"
import { focusRadio, Radio, RadioGroup, labelId as radioLabelId, RadioRef } from "./RadioGroup"
import { SearchInput } from "./SearchInput"
import { SegmentedSelect } from "./SegmentedSelect"
import { Switch, labelId as switchLabelId } from "./Switch"
import { Textarea } from "./Textarea"
import { focusToggleGroupItem, ToggleGroup, ToggleGroupItemRef, toggledValues } from "./ToggleGroup"

/** Runs a scene in its own scope; its steps throw on a failed check, so a resolved run is a passed one. */
const scene = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const { role, label } = HtmlLocator

/** The one pending Command is a focus on the element whose ref key is `key`. */
const expectFocus = (
	s: { readonly pending: ReadonlyArray<{ readonly command: { readonly args: unknown } }> },
	key: string,
) => {
	assert.strictEqual(s.pending.length, 1)
	const args = s.pending[0]?.command.args
	assert.deepStrictEqual(
		typeof args === "object" &&
			args !== null &&
			"ref" in args &&
			typeof args.ref === "object" &&
			args.ref !== null &&
			"key" in args.ref
			? args.ref.key
			: undefined,
		key,
	)
}

describe("text inputs", () => {
	const Message = UiSchema.TaggedEnum({
		ChangedName: { value: Schema.String },
		ChangedNotes: { value: Schema.String },
		ChangedQuery: { value: Schema.String },
		ClearedQuery: {},
		AppliedFilter: {},
	})
	const Form = Html.component({
		name: "TextInputs",
		model: Schema.Struct({
			name: Schema.String,
			notes: Schema.String,
			query: Schema.String,
			applied: Schema.String,
		}),
		message: Message,
	}).make({
		init: () => ({ name: "", notes: "", query: "", applied: "" }),
		update: {
			ChangedName: ($, { value }) => $.evolve({ name: value }),
			ChangedNotes: ($, { value }) => $.evolve({ notes: value }),
			ChangedQuery: ($, { value }) => $.evolve({ query: value }),
			ClearedQuery: ($) => $.evolve({ query: "" }),
			AppliedFilter: ($) => $.evolve({ applied: $.model.query }),
		},
		view: (h, model) =>
			h.div.children(
				Label(h).attr("for", "name").children("Name"),
				Input(h, { id: "name" })
					.value(model.name)
					.on("input", ({ value }) => Message.ChangedName({ value })),
				Label(h).attr("for", "notes").children("Notes"),
				Textarea(h, { id: "notes" })
					.value(model.notes)
					.on("input", ({ value }) => Message.ChangedNotes({ value })),
				SearchInput(h, {
					id: "search",
					value: model.query,
					ariaLabel: "Search",
					onInput: (value) => Message.ChangedQuery({ value }),
					onClear: Message.ClearedQuery(),
				}),
				CompactSearchInput(h, {
					value: model.query,
					ariaLabel: "Filter",
					onInput: (value) => Message.ChangedQuery({ value }),
					onClear: Message.ClearedQuery(),
					onEnter: Message.AppliedFilter(),
				}),
				h.p.attr("role", "status").children(model.applied),
			),
	})

	it("typing into the input and the textarea shows what was typed", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(Form, {})
					s.type(label("Name"), "Ada")
						.expect(label("Name"))
						.toHaveValue("Ada")
						.type(label("Notes"), "two\nlines")
						.expect(label("Notes"))
						.toHaveValue("two\nlines")
				}),
			),
		).resolves.toBeUndefined())

	it("the search input shows a clear button while it has a value, and clearing empties it", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(Form, {})
					s.expect(role("button", { name: "Clear search" }))
						.toBeAbsent()
						.type(label("Search"), "checkout")
						.expect(label("Search"))
						.toHaveValue("checkout")
						.click(role("button", { name: "Clear search" }))
						.expect(label("Search"))
						.toHaveValue("")
						.expect(role("button", { name: "Clear search" }))
						.toBeAbsent()
				}),
			),
		).resolves.toBeUndefined())

	it("Enter in the compact search applies its value without submitting", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(Form, {})
					s.type(label("Filter"), "db")
						.keydown(label("Filter"), "a")
						.expectIgnored()
						.keydown(label("Filter"), "Enter")
						.expectDefaultPrevented()
						.expect(role("status"))
						.toHaveText("db")
				}),
			),
		).resolves.toBeUndefined())
})

describe("field", () => {
	const Message = UiSchema.TaggedEnum({ Changed: { value: Schema.String }, Focused: {}, Blurred: {} })
	const ids = { control: "c", label: "l", error: "e" }
	const FieldForm = Html.component({ name: "FieldForm", model: FieldKit.Model, message: Message }).make({
		init: () => FieldKit.init("a"),
		update: {
			Changed: ($, { value }) => FieldKit.changedValue($.model, value),
			Focused: ($) => FieldKit.focusedControl($.model),
			Blurred: ($) => FieldKit.blurredControl($.model),
		},
		view: (h, model) => {
			const state = FieldKit.stateOf(model, model.value === "")
			return FieldKit.Field(h, { state }).children(
				FieldKit.FieldLabel(h, { ids, state }).children("Name"),
				FieldKit.FieldInput(h, { ids, state })
					.value(model.value)
					.on("input", ({ value }) => Message.Changed({ value }))
					.on("focus", Message.Focused())
					.on("blur", Message.Blurred()),
				state.isInvalid &&
					FieldKit.FieldError(h, { ids, state }).attr("role", "alert").children("Required"),
			)
		},
	})
	const root = Locator.attr("data-slot", "field")

	it("focus, typing and blur move the field state every part mirrors", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(FieldForm, {})
					s.expect(root)
						.toHaveAttribute("data-filled", "")
						.expect(root)
						.toHaveAttribute("data-dirty", false)
						.focus(label("Name"))
						.expect(root)
						.toHaveAttribute("data-focused", "")
						.type(label("Name"), "")
						.expect(label("Name"))
						.toHaveAttribute("aria-invalid", "true")
						.expect(label("Name"))
						.toHaveAttribute("aria-describedby", "e")
						.expect(role("alert"))
						.toHaveText("Required")
						.type(label("Name"), "ab")
						.expect(root)
						.toHaveAttribute("data-dirty", "")
						.blur(label("Name"))
						.expect(root)
						.toHaveAttribute("data-focused", false)
						.expect(root)
						.toHaveAttribute("data-touched", "")
				}),
			),
		).resolves.toBeUndefined())
})

describe("checkbox", () => {
	const Message = UiSchema.TaggedEnum({ Toggled: {} })
	const make = (props: { isIndeterminate?: boolean; isDisabled?: boolean }) =>
		Html.component({
			name: "CheckboxProbe",
			model: Schema.Struct({ isChecked: Schema.Boolean }),
			message: Message,
		}).make({
			init: () => ({ isChecked: false }),
			update: { Toggled: ($) => $.evolve({ isChecked: !$.model.isChecked }) },
			view: (h, model) =>
				Label(h)
					.id(checkboxLabelId("cb-input"))
					.children(
						Checkbox(h, {
							id: "cb",
							inputId: "cb-input",
							isChecked: model.isChecked,
							onToggle: Message.Toggled(),
							...props,
						}),
						" Notify me",
					),
		})
	// Base UI names the box through the wrapping label (`aria-labelledby`), leading space included.
	const box = role("checkbox", { name: /Notify me/ })

	it("a click checks and unchecks it, mirrored in aria-checked and the state attribute", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(make({}), {})
					s.expect(box)
						.toHaveAttribute("aria-checked", "false")
						.expect(box)
						.toHaveAttribute("data-unchecked", "")
						.click(box)
						.expectDefaultPrevented()
						.expect(box)
						.toHaveAttribute("aria-checked", "true")
						.expect(box)
						.toHaveAttribute("data-checked", "")
						.expect(box)
						.toHaveAttribute("data-unchecked", false)
						.click(box)
						.expect(box)
						.toHaveAttribute("aria-checked", "false")
				}),
			),
		).resolves.toBeUndefined())

	it("Space toggles it from the keyboard", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(make({}), {})
					s.keydown(box, " ")
						.expectDefaultPrevented()
						.expect(box)
						.toHaveAttribute("aria-checked", "true")
				}),
			),
		).resolves.toBeUndefined())

	it("indeterminate reads as mixed whatever the checked state", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(make({ isIndeterminate: true }), {})
					s.expect(box)
						.toHaveAttribute("aria-checked", "mixed")
						.expect(box)
						.toHaveAttribute("data-indeterminate", "")
						.click(box)
						.expect(box)
						.toHaveAttribute("aria-checked", "mixed")
				}),
			),
		).resolves.toBeUndefined())

	it("a disabled checkbox leaves the tab order and ignores Space", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(make({ isDisabled: true }), {})
					s.expect(box)
						.toHaveAttribute("aria-disabled", "true")
						.expect(box)
						.toHaveAttribute("tabindex", "-1")
					// No handler at all: the box hears neither Space nor a click.
					expect(() => s.keydown(box, " ")).toThrow(/nothing handles "keydown"/)
					s.expect(box).toHaveAttribute("aria-checked", "false")
				}),
			),
		).resolves.toBeUndefined())
})

describe("switch", () => {
	const Message = UiSchema.TaggedEnum({ Toggled: {} })
	const make = (isDisabled: boolean) =>
		Html.component({
			name: "SwitchProbe",
			model: Schema.Struct({ isChecked: Schema.Boolean }),
			message: Message,
		}).make({
			init: () => ({ isChecked: false }),
			update: { Toggled: ($) => $.evolve({ isChecked: !$.model.isChecked }) },
			view: (h, model) =>
				Label(h)
					.id(switchLabelId("sw-input"))
					.children(
						Switch(h, {
							id: "sw",
							inputId: "sw-input",
							isChecked: model.isChecked,
							isDisabled,
							onToggle: Message.Toggled(),
						}),
						" Live tail",
					),
		})
	const toggle = role("switch", { name: /Live tail/ })
	const thumb = Locator.attr("data-slot", "switch-thumb")

	it("a click turns it on and off; the thumb mirrors the state", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(make(false), {})
					s.expect(toggle)
						.toHaveAttribute("aria-checked", "false")
						.expect(thumb)
						.toHaveAttribute("data-unchecked", "")
						.click(toggle)
						.expect(toggle)
						.toHaveAttribute("aria-checked", "true")
						.expect(toggle)
						.toHaveAttribute("data-checked", "")
						.expect(thumb)
						.toHaveAttribute("data-checked", "")
						.click(toggle)
						.expect(toggle)
						.toHaveAttribute("aria-checked", "false")
				}),
			),
		).resolves.toBeUndefined())

	it("Space toggles it from the keyboard, other keys do not", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(make(false), {})
					s.keydown(toggle, "Enter")
						.expectIgnored()
						.expect(toggle)
						.toHaveAttribute("aria-checked", "false")
						.keydown(toggle, " ")
						.expectHandled()
						.expect(toggle)
						.toHaveAttribute("aria-checked", "true")
				}),
			),
		).resolves.toBeUndefined())

	it("a disabled switch is marked on root and thumb and ignores Space", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(make(true), {})
					s.expect(toggle)
						.toHaveAttribute("aria-disabled", "true")
						.expect(thumb)
						.toHaveAttribute("data-disabled", "")
					expect(() => s.keydown(toggle, " ")).toThrow(/nothing handles "keydown"/)
				}),
			),
		).resolves.toBeUndefined())
})

describe("radio group", () => {
	const ITEMS = [
		{ value: "p50", id: "r-p50", inputId: "r-p50-input" },
		{ value: "p95", id: "r-p95", inputId: "r-p95-input" },
		{ value: "max", id: "r-max", inputId: "r-max-input", isDisabled: true },
		{ value: "p99", id: "r-p99", inputId: "r-p99-input" },
	]
	const Message = UiSchema.TaggedEnum({
		SelectedRadio: { value: Schema.String },
		PressedArrowKey: { value: Schema.String, id: Schema.String },
		CompletedFocusRadio: {},
	})
	const Probe = Html.component({
		name: "RadioProbe",
		model: Schema.Struct({ value: Schema.String }),
		message: Message,
	}).make({
		init: () => ({ value: "p95" }),
		update: {
			SelectedRadio: ($, { value }) => $.evolve({ value }),
			PressedArrowKey: ($, { value, id }) =>
				$.evolve({ value }).run(focusRadio(id, Message.CompletedFocusRadio())),
			CompletedFocusRadio: ($) => $.model,
		},
		view: (h, model) => {
			const config = {
				value: Option.some(model.value),
				items: ITEMS,
				onSelect: (value: string) => Message.SelectedRadio({ value }),
				onMove: (item: { value: string; id: string }) =>
					Message.PressedArrowKey({ value: item.value, id: item.id }),
			}
			return RadioGroup(h, { label: "Percentile" }).children(
				Arr.map(ITEMS, (item) =>
					Label(h)
						.id(radioLabelId(item.inputId))
						.children(Radio(h, config, item.value), ` ${item.value}`),
				),
			)
		},
	})
	const radio = (value: string) => role("radio", { name: new RegExp(value) })

	it("clicking a radio checks it and unchecks the previous one", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(Probe, {})
					s.expect(role("radiogroup", { name: "Percentile" }))
						.toExist()
						.expect(radio("p95"))
						.toHaveAttribute("aria-checked", "true")
						.click(radio("p50"))
						.expect(radio("p50"))
						.toHaveAttribute("aria-checked", "true")
						.expect(radio("p50"))
						.toHaveAttribute("data-composite-item-active", "")
						.expect(radio("p95"))
						.toHaveAttribute("aria-checked", "false")
				}),
			),
		).resolves.toBeUndefined())

	it("arrow keys check the next enabled radio, skipping disabled ones, and move focus", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(Probe, {})
					s.keydown(radio("p95"), "ArrowRight").expectExact(HtmlCommand.Focus)
					expectFocus(s, RadioRef.at("r-p99").key)
					s.resolve(HtmlCommand.Focus, { found: true })
						.expect(radio("p99"))
						.toHaveAttribute("aria-checked", "true")
						.keydown(radio("p99"), "ArrowRight")
						.resolve(HtmlCommand.Focus, { found: true })
						.expect(radio("p50"))
						.toHaveAttribute("aria-checked", "true")
				}),
			),
		).resolves.toBeUndefined())

	it("a disabled radio cannot be checked", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(Probe, {})
					s.expect(radio("max")).toHaveAttribute("aria-disabled", "true")
					expect(() => s.keydown(radio("max"), " ")).toThrow(/nothing handles "keydown"/)
					s.expect(radio("max")).toHaveAttribute("aria-checked", "false")
				}),
			),
		).resolves.toBeUndefined())
})

describe("toggle group", () => {
	const ITEMS = [
		{ value: "logs", label: "Logs" },
		{ value: "traces", label: "Traces" },
		{ value: "metrics", label: "Metrics" },
	]
	const Message = UiSchema.TaggedEnum({
		ClickedItem: { value: Schema.String, index: Schema.Finite },
		PressedArrowKey: { index: Schema.Finite },
		CompletedFocusItem: {},
	})
	const make = (isMultiple: boolean, values: ReadonlyArray<string>) =>
		Html.component({
			name: "ToggleGroupProbe",
			model: Schema.Struct({ values: Schema.Array(Schema.String), highlightedIndex: Schema.Finite }),
			message: Message,
		}).make({
			init: () => ({ values, highlightedIndex: 0 }),
			update: {
				ClickedItem: ($, { value, index }) =>
					$.evolve({
						values: toggledValues($.model.values, value, isMultiple),
						highlightedIndex: index,
					}),
				PressedArrowKey: ($, { index }) =>
					$.evolve({ highlightedIndex: index }).run(
						focusToggleGroupItem("Signals", index, Message.CompletedFocusItem()),
					),
				CompletedFocusItem: ($) => $.model,
			},
			view: (h, model) =>
				ToggleGroup(h, {
					label: "Signals",
					isMultiple,
					values: model.values,
					highlightedIndex: model.highlightedIndex,
					onClick: (value, index) => Message.ClickedItem({ value, index }),
					onArrow: (index) => Message.PressedArrowKey({ index }),
					items: ITEMS,
					variant: "outline",
				}),
		})
	const item = (name: string) => role("button", { name })

	it("single: pressing an item releases the previous one, pressing it again empties the group", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(make(false, ["logs"]), {})
					s.click(item("Traces"))
						.expect(item("Traces"))
						.toHaveAttribute("aria-pressed", "true")
						.expect(item("Logs"))
						.toHaveAttribute("aria-pressed", "false")
						.click(item("Traces"))
						.expect(item("Traces"))
						.toHaveAttribute("aria-pressed", "false")
				}),
			),
		).resolves.toBeUndefined())

	it("multiple: items press independently", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(make(true, ["logs"]), {})
					s.click(item("Metrics"))
						.expect(item("Logs"))
						.toHaveAttribute("aria-pressed", "true")
						.expect(item("Metrics"))
						.toHaveAttribute("aria-pressed", "true")
						.expect(item("Metrics"))
						.toHaveAttribute("data-pressed", "")
				}),
			),
		).resolves.toBeUndefined())

	it("arrow keys move the tab stop and focus around the group, wrapping at the ends", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(make(false, []), {})
					s.expect(item("Logs"))
						.toHaveAttribute("tabindex", "0")
						.keydown(item("Logs"), "ArrowLeft")
						.expectExact(HtmlCommand.Focus)
					expectFocus(s, ToggleGroupItemRef.at("Signals").at(2).key)
					s.resolve(HtmlCommand.Focus, { found: true })
						.expect(item("Metrics"))
						.toHaveAttribute("tabindex", "0")
						.expect(item("Logs"))
						.toHaveAttribute("tabindex", "-1")
				}),
			),
		).resolves.toBeUndefined())
})

describe("segmented select", () => {
	const Message = UiSchema.TaggedEnum({ Picked: { kind: Schema.String } })
	const Probe = Html.component({
		name: "SegmentedProbe",
		model: Schema.Struct({ kind: Schema.String }),
		message: Message,
	}).make({
		init: () => ({ kind: "http" }),
		update: { Picked: ($, { kind }) => $.evolve({ kind }) },
		view: (h, model) =>
			SegmentedSelect(h, {
				ariaLabel: "Monitor type",
				value: model.kind,
				onChange: (kind) => Message.Picked({ kind }),
				options: [
					{ value: "http", label: "HTTP" },
					{ value: "tcp", label: "TCP" },
					{ value: "dns", label: "DNS", isDisabled: true },
				],
			}),
	})
	const option = (name: string) => role("button", { name })

	it("every enabled option is a tab stop, so the keyboard can reach and pick each one", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(Probe, {})
					s.expect(option("HTTP"))
						.toHaveAttribute("tabindex", "0")
						.expect(option("TCP"))
						.toHaveAttribute("tabindex", "0")
						.expect(option("DNS"))
						.toHaveAttribute("tabindex", "-1")
						.click(option("TCP"))
						.expect(option("TCP"))
						.toHaveAttribute("aria-pressed", "true")
						.expect(option("HTTP"))
						.toHaveAttribute("aria-pressed", "false")
						.expect(option("HTTP"))
						.toHaveAttribute("tabindex", "0")
				}),
			),
		).resolves.toBeUndefined())
})

describe("choice card and native select", () => {
	const Message = UiSchema.TaggedEnum({
		PickedPlan: { plan: Schema.String },
		PickedPercentile: { value: Schema.String },
	})
	const Probe = Html.component({
		name: "PickerProbe",
		model: Schema.Struct({ plan: Schema.String, percentile: Schema.String }),
		message: Message,
	}).make({
		init: () => ({ plan: "team", percentile: "p50" }),
		update: {
			PickedPlan: ($, { plan }) => $.evolve({ plan }),
			PickedPercentile: ($, { value }) => $.evolve({ percentile: value }),
		},
		view: (h, model) =>
			h.div.children(
				Arr.map(["team", "scale"], (plan) =>
					ChoiceCard(
						h,
						{
							type: "radio",
							name: "plan",
							isChecked: model.plan === plan,
							label: plan,
							onChange: Message.PickedPlan({ plan }),
						},
						[plan],
					),
				),
				NativeSelect(h, { value: model.percentile }, [
					nativeOption("p50", "p50"),
					nativeOption("p99", "p99"),
				])
					.attr("aria-label", "Percentile")
					.on("change", ({ value }) => Message.PickedPercentile({ value })),
			),
	})

	it("a click on a card checks its radio; a change on the select shows the picked value", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(Probe, {})
					s.expect(label("scale"))
						.toBeChecked(false)
						.click(label("scale"))
						.expect(label("scale"))
						.toBeChecked()
						.expect(label("team"))
						.toBeChecked(false)
						.change(label("Percentile"), "p99")
						.expect(label("Percentile"))
						.toHaveValue("p99")
				}),
			),
		).resolves.toBeUndefined())
})

describe("otp field", () => {
	const Message = UiSchema.TaggedEnum({ Edited: { edit: Otp.OtpEdit }, CompletedFocusSlot: {} })
	const Probe = Html.component({ name: "OtpProbe", model: Otp.Model, message: Message }).make({
		init: () => Otp.init({ id: "otp", length: 6 }),
		update: {
			Edited: ($, { edit }) => {
				const next = Otp.applyOtpEdit($.model, edit)
				return Option.match(next.focus, {
					onNone: () => $.set(next.model),
					onSome: (index) =>
						$.set(next.model).run(
							Otp.focusOtpSlot($.model.id, index, Message.CompletedFocusSlot()),
						),
				})
			},
			CompletedFocusSlot: ($) => $.model,
		},
		view: (h, model) => {
			const config = { model, onEdit: (edit: Otp.OtpEdit) => Message.Edited({ edit }), label: "Code" }
			return h.div.children(
				Otp.OtpField(
					h,
					config,
					Arr.map(Arr.range(0, 5), (index) =>
						Otp.OtpFieldInput(h, config, index).attr("aria-label", `Digit ${index + 1}`),
					),
				),
			)
		},
	})
	const digit = (n: number) => label(`Digit ${n}`)
	const hidden = Locator.attr("id", "otp-hidden-input")
	const slotKey = (index: number) => Otp.OtpSlotRef.at("otp").at(index).key

	it("typing a digit fills the slot and moves focus and the tab stop on", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(Probe, {})
					s.expect(digit(1))
						.toHaveAttribute("tabindex", "0")
						.type(digit(1), "7")
						.expectExact(HtmlCommand.Focus)
					expectFocus(s, slotKey(1))
					s.resolve(HtmlCommand.Focus, { found: true })
						.expect(digit(1))
						.toHaveValue("7")
						.expect(digit(1))
						.toHaveAttribute("data-filled", "")
						.expect(digit(2))
						.toHaveAttribute("tabindex", "0")
						.expect(hidden)
						.toHaveValue("7")
				}),
			),
		).resolves.toBeUndefined())

	it("a pasted code fills every slot from there and marks the field complete", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(Probe, {})
					s.type(digit(1), "12-34 56789").expectExact(HtmlCommand.Focus)
					expectFocus(s, slotKey(5))
					s.resolve(HtmlCommand.Focus, { found: true })
						.expect(hidden)
						.toHaveValue("123456")
						.expect(role("group", { name: "Code" }))
						.toHaveAttribute("data-complete", "")
				}),
			),
		).resolves.toBeUndefined())

	it("a rejected character leaves the slot empty and focus where it is", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(Probe, {})
					s.type(digit(1), "a").expectNone().expect(digit(1)).toHaveValue("")
				}),
			),
		).resolves.toBeUndefined())

	it("Backspace on an empty slot clears the previous one and moves focus back", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(Probe, {})
					s.type(digit(1), "12")
						.resolve(HtmlCommand.Focus, { found: true })
						.keydown(digit(2), "Backspace")
						.expectIgnored()
						.keydown(digit(3), "Backspace")
						.expectDefaultPrevented()
						.expectExact(HtmlCommand.Focus)
					expectFocus(s, slotKey(1))
					s.resolve(HtmlCommand.Focus, { found: true })
						.expect(digit(2))
						.toHaveValue("")
						.expect(hidden)
						.toHaveValue("1")
				}),
			),
		).resolves.toBeUndefined())
})
