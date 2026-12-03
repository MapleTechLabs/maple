// @effect-diagnostics experimentalApiUsage:off
import { baselineDifference } from "../parity/baseline"
import { describe, expect, it } from "vitest"
import { nativeOptGroup, nativeOption } from "../ui/native-select.helpers"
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
				await baselineDifference((h) => Input(h, options).value("v").attr("placeholder", "Name")),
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
				await baselineDifference((h) => Textarea(h, options).value("notes").attr("rows", "3")),
			).toBeNull()
		}
	})

	it("label, bare input, inline rename input and file input", async () => {
		expect(
			await baselineDifference((h) => Label(h, { className: "gap-3" }).id("l").children("Name")),
		).toBeNull()
		expect(await baselineDifference((h) => Label(h).children("Plain"))).toBeNull()
		expect(
			await baselineDifference((h) => BareInput(h, { id: "tag", className: "flex-1" }).value("x")),
		).toBeNull()
		expect(await baselineDifference((h) => BareInput(h))).toBeNull()
		for (const options of [{}, { isPageTitle: true, className: "w-full" }] as const) {
			expect(await baselineDifference((h) => InlineRenameInput(h, options).value("Board"))).toBeNull()
		}
		for (const options of [
			{ id: "f", label: "Import" },
			{ id: "g", label: "Logo", accept: "image/*", className: "peer" },
		] as const) {
			expect(
				await baselineDifference((h) => FileInput(h, { ...options, onChange: () => "Picked" })),
			).toBeNull()
		}
	})

	it("input group parts", async () => {
		expect(
			await baselineDifference((h) =>
				InputGroup(h, { className: "w-60" }).children(
					InputGroupAddon(h).children(Icon(h, "MagnifierIcon")),
					InputGroupInput(h, { id: "q", size: "sm", controlClassName: "font-mono" }),
					InputGroupAddon(h, { align: "inline-end", className: "gap-1" }).children(
						InputGroupText(h, { className: "tabular-nums" }).children("3"),
						InputGroupButton(h, { variant: "outline" }, ["Go"]),
					),
					InputGroupAddon(h, { align: "block-end" }).children(InputGroupText(h).children("Hint")),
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
				await baselineDifference((h) =>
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
			await baselineDifference((h) =>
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
				await baselineDifference((h) =>
					SearchInput(h, { ...options, onInput: () => "Typed", onClear: "Cleared" }),
				),
			).toBeNull()
		}
		expect(
			await baselineDifference((h) =>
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
				await baselineDifference((h) =>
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
				await baselineDifference((h) =>
					NativeSelect(h, options, entries).attr("aria-label", "Percentile"),
				),
			).toBeNull()
		}
		expect(
			await baselineDifference((h) =>
				NativeSelect(h, { value: "p50", leading: h.span.class("size-2") }, entries),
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
				await baselineDifference((h) => ChoiceCard(h, { ...options, onChange: "Picked" }, ["Card"])),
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
			expect(await baselineDifference((h) => CopyableField(h, options))).toBeNull()
		}
	})
})
