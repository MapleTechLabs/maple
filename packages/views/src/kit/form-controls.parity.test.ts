// @effect-diagnostics experimentalApiUsage:off
import { describe, expect, it } from "vitest"
import { parityDifference } from "../parity/render"
import { bareInput } from "../ui/bare-input"
import { compactSearchInput } from "../ui/compact-search-input"
import * as FoldkitCopyButton from "../ui/copy-button"
import { choiceCard } from "../ui/choice-card"
import { copyableField } from "../ui/copyable-field"
import * as FoldkitField from "../ui/field"
import { fileInput } from "../ui/file-input"
import { icon } from "../ui/icon"
import { inlineRenameInput } from "../ui/inline-rename-input"
import { input } from "../ui/input"
import {
	inputGroup,
	inputGroupAddon,
	inputGroupButton,
	inputGroupInput,
	inputGroupText,
} from "../ui/input-group"
import { label } from "../ui/label"
import { nativeOptGroup, nativeOption, nativeSelect } from "../ui/native-select"
import { searchInput } from "../ui/search-input"
import { textarea } from "../ui/textarea"
import { BareInput } from "./BareInput"
import { ChoiceCard } from "./ChoiceCard"
import { CompactSearchInput } from "./CompactSearchInput"
import { CopyableField } from "./CopyableField"
import {
	Field,
	FieldDescription,
	FieldError,
	FieldErrorText,
	FieldGroupLabel,
	FieldInput,
	FieldLabel,
	init,
	stateOf,
} from "./Field"
import { FileInput } from "./FileInput"
import { Icon } from "./Icon"
import { InlineRenameInput } from "./InlineRenameInput"
import { Input } from "./Input"
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput, InputGroupText } from "./InputGroup"
import { Label } from "./Label"
import { NativeSelect } from "./NativeSelect"
import { SearchInput } from "./SearchInput"
import { Textarea } from "./Textarea"

const STATE = { isInvalid: true, isDirty: true, isFilled: true, isFocused: true, isTouched: true }

describe("text input parity", () => {
	it("the input in each size, type and state", async () => {
		for (const options of [
			{ id: "a" },
			{ id: "b", size: "sm", type: "search", className: "w-40", controlClassName: "font-mono" },
			{ id: "c", size: "lg", isUnstyled: true, isDisabled: true },
			{ id: "d", type: "email", fieldState: STATE },
		] as const) {
			expect(
				await parityDifference(
					(h) => input(h, { ...options, attributes: [h.Value("v"), h.Placeholder("Name")] }),
					(h) => Input(h, options).value("v").attr("placeholder", "Name"),
				),
			).toBeNull()
		}
	})

	it("the textarea in each size; className on the wrapper, controlClassName on the textarea", async () => {
		for (const options of [
			{ id: "t1" },
			{ id: "t2", size: "sm", className: "max-w-md", controlClassName: "font-mono" },
			{ id: "t3", size: "lg", isUnstyled: true, isDisabled: true },
		] as const) {
			expect(
				await parityDifference(
					(h) => textarea(h, { ...options, defaultValue: "notes", attributes: [h.Rows(3)] }),
					(h) => Textarea(h, options).value("notes").attr("rows", "3"),
				),
			).toBeNull()
		}
	})

	it("label, bare input, inline rename input and file input", async () => {
		expect(
			await parityDifference(
				(h) => label(h, { className: "gap-3", attributes: [h.Id("l")] }, ["Name"]),
				(h) => Label(h, { className: "gap-3" }).id("l").children("Name"),
			),
		).toBeNull()
		expect(
			await parityDifference(
				(h) => label(h, {}, ["Plain"]),
				(h) => Label(h).children("Plain"),
			),
		).toBeNull()
		expect(
			await parityDifference(
				(h) => bareInput(h, { id: "tag", className: "flex-1", attributes: [h.Value("x")] }),
				(h) => BareInput(h, { id: "tag", className: "flex-1" }).value("x"),
			),
		).toBeNull()
		expect(
			await parityDifference(
				(h) => bareInput(h, {}),
				(h) => BareInput(h),
			),
		).toBeNull()
		for (const options of [{}, { isPageTitle: true, className: "w-full" }] as const) {
			expect(
				await parityDifference(
					(h) => inlineRenameInput(h, { ...options, attributes: [h.Value("Board")] }),
					(h) => InlineRenameInput(h, options).value("Board"),
				),
			).toBeNull()
		}
		for (const options of [
			{ id: "f", label: "Import" },
			{ id: "g", label: "Logo", accept: "image/*", className: "peer" },
		] as const) {
			expect(
				await parityDifference(
					(h) => fileInput(h, { ...options, onChange: () => "Picked" }),
					(h) => FileInput(h, { ...options, onChange: () => "Picked" }),
				),
			).toBeNull()
		}
	})

	it("input group parts", async () => {
		expect(
			await parityDifference(
				(h) =>
					inputGroup(h, { className: "w-60" }, [
						inputGroupAddon(h, {}, [icon(h, "MagnifierIcon")]),
						inputGroupInput(h, { id: "q", size: "sm", controlClassName: "font-mono" }),
						inputGroupAddon(h, { align: "inline-end", className: "gap-1" }, [
							inputGroupText(h, { className: "tabular-nums" }, ["3"]),
							inputGroupButton(h, { variant: "outline" }, ["Go"]),
						]),
						inputGroupAddon(h, { align: "block-end" }, [inputGroupText(h, {}, ["Hint"])]),
					]),
				(h) =>
					InputGroup(h, { className: "w-60" }).children(
						InputGroupAddon(h).children(Icon(h, "MagnifierIcon")),
						InputGroupInput(h, { id: "q", size: "sm", controlClassName: "font-mono" }),
						InputGroupAddon(h, { align: "inline-end", className: "gap-1" }).children(
							InputGroupText(h, { className: "tabular-nums" }).children("3"),
							InputGroupButton(h, { variant: "outline" }, ["Go"]),
						),
						InputGroupAddon(h, { align: "block-end" }).children(
							InputGroupText(h).children("Hint"),
						),
					),
			),
		).toBeNull()
	})
})

describe("field parity", () => {
	const ids = { control: "c", label: "l", error: "e", description: "d" }
	for (const [name, state] of [
		["a fresh field", stateOf(init(), false)],
		[
			"an edited invalid field",
			stateOf({ ...init("a"), value: "ab", isFocused: true, isTouched: true }, true),
		],
	] as const) {
		it(`every part, ${name}`, async () => {
			expect(
				await parityDifference(
					(h) =>
						FoldkitField.field(h, { state, className: "w-full" }, [
							FoldkitField.fieldLabel(h, { ids, state, isEyebrow: true }, "Name"),
							FoldkitField.input(h, {
								ids,
								state,
								attributes: [h.Value("ab")],
								className: "max-w-sm",
							}),
							FoldkitField.fieldDescription(h, { ids, state }, "Shown on invoices."),
							FoldkitField.fieldError(
								h,
								{ ids, state, attributes: [h.Role("alert")] },
								"Too short",
							),
						]),
					(h) =>
						Field(h, { state, className: "w-full" }).children(
							FieldLabel(h, { ids, state, isEyebrow: true }).children("Name"),
							FieldInput(h, { ids, state, className: "max-w-sm" }).value("ab"),
							FieldDescription(h, { ids, state }).children("Shown on invoices."),
							FieldError(h, { ids, state }).attr("role", "alert").children("Too short"),
						),
				),
			).toBeNull()
		})
	}

	it("a field without a description, disabled, and the free-standing labels and errors", async () => {
		const bare = { control: "c", label: "l", error: "e" }
		const state = stateOf(init(), true)
		expect(
			await parityDifference(
				(h) =>
					h.div(
						[],
						[
							FoldkitField.input(h, { ids: bare, state, attributes: [], isDisabled: true }),
							FoldkitField.fieldDescription(
								h,
								{ ids: bare, state, className: "mt-1" },
								"No id",
							),
							FoldkitField.fieldGroupLabel(h, { isEyebrow: true }, "Tags"),
							FoldkitField.fieldGroupLabel(h, {}, "Rows"),
							FoldkitField.fieldErrorText(h, { className: "mt-2" }, "Fix the rules"),
						],
					),
				(h) =>
					h.div.children(
						FieldInput(h, { ids: bare, state, isDisabled: true }),
						FieldDescription(h, { ids: bare, state, className: "mt-1" }).children("No id"),
						FieldGroupLabel(h, { isEyebrow: true }).children("Tags"),
						FieldGroupLabel(h).children("Rows"),
						FieldErrorText(h, { className: "mt-2" }).children("Fix the rules"),
					),
			),
		).toBeNull()
	})
})

describe("search input parity", () => {
	it("empty, filled, with trailing content", async () => {
		for (const options of [
			{ id: "s", value: "" },
			{
				id: "s",
				value: "checkout",
				placeholder: "Search",
				ariaLabel: "Search services",
				size: "default",
			},
			{ id: "s", value: "", clearLabel: "Clear", className: "w-72" },
		] as const) {
			expect(
				await parityDifference(
					(h) => searchInput(h, { ...options, onInput: () => "Typed", onClear: "Cleared" }),
					(h) => SearchInput(h, { ...options, onInput: () => "Typed", onClear: "Cleared" }),
				),
			).toBeNull()
		}
		expect(
			await parityDifference(
				(h) =>
					searchInput(h, {
						id: "s",
						value: "x",
						onInput: () => "Typed",
						onClear: "Cleared",
						trailing: [h.span([], ["3 of 9"])],
					}),
				(h) =>
					SearchInput(h, {
						id: "s",
						value: "x",
						onInput: () => "Typed",
						onClear: "Cleared",
						trailing: [h.span.children("3 of 9")],
					}),
			),
		).toBeNull()
	})

	it("the compact search, empty and filled", async () => {
		for (const options of [
			{ value: "", ariaLabel: "Filter" },
			{
				value: "db",
				ariaLabel: "Filter",
				placeholder: "Filter…",
				clearLabel: "Clear",
				className: "w-48",
			},
		] as const) {
			expect(
				await parityDifference(
					(h) =>
						compactSearchInput(h, {
							...options,
							onInput: () => "Typed",
							onClear: "Cleared",
							onEnter: "Go",
						}),
					(h) =>
						CompactSearchInput(h, {
							...options,
							onInput: () => "Typed",
							onClear: "Cleared",
							onEnter: "Go",
						}),
				),
			).toBeNull()
		}
	})
})

describe("native select parity", () => {
	const entries = [
		nativeOption("p50", "p50"),
		nativeOptGroup("Tail", [
			{ value: "p95", label: "p95" },
			{ value: "p99", label: "p99" },
		]),
	]
	it("uncontrolled, controlled, small, disabled, with a leading mark", async () => {
		for (const options of [
			{},
			{ defaultValue: "p99", className: "w-32" },
			{ value: "p95", size: "sm", isDisabled: true },
		] as const) {
			expect(
				await parityDifference(
					(h) => nativeSelect(h, { ...options, attributes: [h.AriaLabel("Percentile")] }, entries),
					(h) => NativeSelect(h, options, entries).attr("aria-label", "Percentile"),
				),
			).toBeNull()
		}
		expect(
			await parityDifference(
				(h) => nativeSelect(h, { value: "p50", leading: h.span([h.Class("size-2")], []) }, entries),
				(h) => NativeSelect(h, { value: "p50", leading: h.span.class("size-2") }, entries),
			),
		).toBeNull()
	})
})

describe("choice card parity", () => {
	it("radio and checkbox cards, checked, unchecked and disabled", async () => {
		for (const options of [
			{ type: "radio", name: "plan", isChecked: true, label: "Team", className: "p-4" },
			{ type: "checkbox", isChecked: false, label: "Logs" },
			{ type: "radio", isChecked: false, isDisabled: true, label: "Enterprise" },
		] as const) {
			expect(
				await parityDifference(
					(h) => choiceCard(h, { ...options, onChange: "Picked" }, ["Card"]),
					(h) => ChoiceCard(h, { ...options, onChange: "Picked" }, ["Card"]),
				),
			).toBeNull()
		}
	})
})

describe("copyable field parity", () => {
	it("plain, labelled, masked and revealed", async () => {
		const key = "maple_sk_live_0123456789abcdef"
		for (const options of [
			{ id: "k1", value: "https://ingest.maple.dev" },
			{
				id: "k2",
				value: key,
				label: "Ingest key",
				copyLabel: "key",
				masked: { isVisible: false, onToggle: "Toggled" },
			},
			{ id: "k3", value: key, label: "Ingest key", masked: { isVisible: true, onToggle: "Toggled" } },
		] as const) {
			expect(
				await parityDifference(
					(h) =>
						copyableField(h, {
							...options,
							copy: FoldkitCopyButton.init(),
							toCopyMessage: (message) => message,
						}),
					(h) => CopyableField(h, options),
				),
			).toBeNull()
		}
	})
})
