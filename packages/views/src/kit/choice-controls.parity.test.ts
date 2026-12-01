// @effect-diagnostics experimentalApiUsage:off
import { Array as Arr, Option } from "effect"
import { describe, expect, it } from "vitest"
import { parityDifference, definedFields } from "../parity/render"
import * as FoldkitCheckbox from "../ui/checkbox"
import { checkboxCard, radioCard } from "../ui/control-card"
import { icon } from "../ui/icon"
import * as FoldkitOtp from "../ui/otp-field"
import * as FoldkitRadio from "../ui/radio-group"
import { multiSegmentedSelect, segmentedSelect } from "../ui/segmented-select"
import * as FoldkitSwitch from "../ui/switch"
import { toggle, togglePrimitive } from "../ui/toggle"
import * as FoldkitToggleGroup from "../ui/toggle-group"
import { Checkbox } from "./Checkbox"
import { CheckboxCard, RadioCard } from "./ControlCard"
import { Icon } from "./Icon"
import { OtpField, OtpFieldInput, OtpFieldSeparator } from "./OtpField"
import { Radio, RadioGroup } from "./RadioGroup"
import { MultiSegmentedSelect, SegmentedSelect } from "./SegmentedSelect"
import { Switch, SwitchControl } from "./Switch"
import { ControlledToggleGroup, ToggleGroup } from "./ToggleGroup"
import { Toggle, TogglePrimitive } from "./Toggle"

const same = <A>(message: A) => message

describe("checkbox parity", () => {
	it("unchecked, checked, indeterminate, disabled, labelled", async () => {
		for (const [isChecked, inputs] of [
			[false, {}],
			[true, { className: "mt-1", ariaLabel: "Notify" }],
			[false, { isIndeterminate: true }],
			[true, { isDisabled: true }],
		] as const) {
			expect(
				await parityDifference(
					(h) =>
						h.div(
							[],
							FoldkitCheckbox.view(h, {
								model: FoldkitCheckbox.init(isChecked),
								toParentMessage: same,
								id: "cb",
								inputId: "cb-input",
								...inputs,
							}),
						),
					(h) =>
						h.div.children(
							Checkbox(h, {
								id: "cb",
								inputId: "cb-input",
								isChecked,
								onToggle: "Toggled",
								...inputs,
							}),
						),
				),
			).toBeNull()
		}
	})
})

describe("switch parity", () => {
	it("the submodel view, on, off and disabled", async () => {
		for (const [isChecked, isDisabled] of [
			[false, false],
			[true, false],
			[true, true],
		] as const) {
			expect(
				await parityDifference(
					(h) =>
						h.div(
							[],
							FoldkitSwitch.view(h, {
								model: FoldkitSwitch.init(isChecked),
								toParentMessage: same,
								id: "sw",
								inputId: "sw-input",
								isDisabled,
								className: "ml-2",
							}),
						),
					(h) =>
						h.div.children(
							Switch(h, {
								id: "sw",
								inputId: "sw-input",
								isChecked,
								isDisabled,
								className: "ml-2",
								onToggle: "Toggled",
							}),
						),
				),
			).toBeNull()
		}
	})

	it("the control with every option, and one that only shows a state", async () => {
		const full = {
			id: "s",
			inputId: "s-input",
			isChecked: true,
			ariaLabel: "Live",
			labelledBy: "lbl",
			describedBy: "desc",
			isFilled: true,
		}
		expect(
			await parityDifference(
				(h) => h.div([], FoldkitSwitch.switchControl(h, { ...full, onToggle: "Toggled" })),
				(h) => h.div.children(SwitchControl(h, { ...full, onToggle: "Toggled" })),
			),
		).toBeNull()
		expect(
			await parityDifference(
				(h) =>
					h.div(
						[],
						FoldkitSwitch.switchControl(h, { id: "s", inputId: "s-input", isChecked: false }),
					),
				(h) => h.div.children(SwitchControl(h, { id: "s", inputId: "s-input", isChecked: false })),
			),
		).toBeNull()
	})
})

describe("radio group parity", () => {
	const items: ReadonlyArray<FoldkitRadio.RadioItem> = [
		{ value: "p50", id: "r-p50", inputId: "r-p50-input" },
		{ value: "p95", id: "r-p95", inputId: "r-p95-input" },
		{ value: "max", id: "r-max", inputId: "r-max-input", isDisabled: true },
	]
	for (const value of [undefined, "p95", "max"] as const) {
		it(`radios with ${value ?? "nothing"} checked`, async () => {
			const config = {
				value: Option.fromUndefinedOr(value),
				items,
				onSelect: same,
				onMove: () => "Moved",
			}
			expect(
				await parityDifference(
					(h) => {
						const fk = { model: FoldkitRadio.init(value), toParentMessage: same, items }
						return FoldkitRadio.radioGroup(
							h,
							{ label: "Percentile", className: "gap-2" },
							Arr.flatMap(items, (item) => FoldkitRadio.radio(h, fk, item.value, "mt-px")),
						)
					},
					(h) =>
						RadioGroup(h, { label: "Percentile", className: "gap-2" }).children(
							Arr.flatMap(items, (item) => Radio(h, config, item.value, "mt-px")),
						),
				),
			).toBeNull()
		})
	}

	it("a primitive radio, an unknown value, and an unlabelled group", async () => {
		const config = { value: Option.some("p50"), items, onSelect: same, onMove: () => "Moved" }
		expect(
			await parityDifference(
				(h) => {
					const fk = { model: FoldkitRadio.init("p50"), toParentMessage: same, items }
					return FoldkitRadio.radioGroup(h, {}, [
						...FoldkitRadio.radio(h, fk, "p50", "card", { children: ["P50"] }),
						...FoldkitRadio.radio(h, fk, "p95", undefined, { children: ["P95"] }),
						...FoldkitRadio.radio(h, fk, "nope"),
					])
				},
				(h) =>
					RadioGroup(h).children(
						Radio(h, config, "p50", "card", { children: ["P50"] }),
						Radio(h, config, "p95", undefined, { children: ["P95"] }),
						Radio(h, config, "nope"),
					),
			),
		).toBeNull()
	})
})

describe("toggle parity", () => {
	it("the toggle in each variant, size and state", async () => {
		for (const options of [
			{ isPressed: false },
			{ isPressed: true, variant: "outline", size: "sm", className: "w-20" },
			{ isPressed: false, isDisabled: true, size: "xs" },
			{ isPressed: true, variant: "segment", size: "lg" },
		] as const) {
			expect(
				await parityDifference(
					(h) => toggle(h, { ...options, onClick: "Clicked" }, [icon(h, "BoltIcon"), "Bold"]),
					(h) => Toggle(h, { ...options, onClick: "Clicked" }, [Icon(h, "BoltIcon"), "Bold"]),
				),
			).toBeNull()
		}
		expect(
			await parityDifference(
				(h) =>
					togglePrimitive(
						h,
						{ isPressed: true, onClick: "C", className: "x", slot: "tab", tabIndex: -1 },
						["T"],
					),
				(h) =>
					TogglePrimitive(
						h,
						{ isPressed: true, onClick: "C", className: "x", slot: "tab", tabIndex: -1 },
						["T"],
					),
			),
		).toBeNull()
	})
})

describe("toggle group parity", () => {
	const items = [
		{ value: "logs", label: "Logs" },
		{ value: "traces", label: "Traces", className: "gap-1" },
		{ value: "metrics", label: "Metrics" },
	]
	for (const look of [
		{},
		{ variant: "outline", size: "sm" },
		{ variant: "outline", isConnected: false, itemClassName: "px-4", className: "mt-2" },
		{ variant: "default", size: "xs" },
		{ variant: "outline", size: "xs" },
	] as const) {
		it(`the group ${JSON.stringify(look)}`, async () => {
			for (const [values, isMultiple, label] of [
				[["traces"], false, "Signals"],
				[["logs", "metrics"], true, ""],
			] as const) {
				expect(
					await parityDifference(
						(h) =>
							FoldkitToggleGroup.view(h, {
								model: {
									...FoldkitToggleGroup.init({ label, isMultiple, values }),
									highlightedIndex: 1,
								},
								toParentMessage: same,
								items,
								...look,
							}),
						(h) =>
							ToggleGroup(h, {
								label,
								isMultiple,
								values,
								highlightedIndex: 1,
								onClick: () => "Clicked",
								onArrow: () => "Arrow",
								items,
								...look,
							}),
					),
				).toBeNull()
			}
		})
	}

	it("items with their own children, and the controlled group", async () => {
		expect(
			await parityDifference(
				(h) =>
					FoldkitToggleGroup.view(h, {
						model: FoldkitToggleGroup.init({ label: "Level", values: [] }),
						toParentMessage: same,
						items: [
							{
								value: "err",
								label: "Errors",
								children: [h.span([h.Class("size-2")], []), "Errors 3"],
							},
						],
					}),
				(h) =>
					ToggleGroup(h, {
						label: "Level",
						values: [],
						highlightedIndex: 0,
						onClick: () => "Clicked",
						onArrow: () => "Arrow",
						items: [
							{ value: "err", label: "Errors", children: [h.span.class("size-2"), "Errors 3"] },
						],
					}),
			),
		).toBeNull()
		expect(
			await parityDifference(
				(h) =>
					FoldkitToggleGroup.controlledView(h, {
						label: "View",
						size: "sm",
						className: "ml-auto",
						itemClassName: "px-2",
						items: [
							{ isPressed: true, onClick: "Raw", children: ["Raw"] },
							{ isPressed: false, onClick: "Pretty", children: ["Pretty"] },
						],
					}),
				(h) =>
					ControlledToggleGroup(h, {
						label: "View",
						size: "sm",
						className: "ml-auto",
						itemClassName: "px-2",
						items: [
							{ isPressed: true, onClick: "Raw", children: ["Raw"] },
							{ isPressed: false, onClick: "Pretty", children: ["Pretty"] },
						],
					}),
			),
		).toBeNull()
	})
})

describe("segmented select parity", () => {
	for (const size of [undefined, "xs", "sm", "lg"] as const) {
		it(`the segmented select at ${size ?? "default"} size`, async () => {
			expect(
				await parityDifference(
					(h) =>
						segmentedSelect(
							h,
							definedFields({
								value: "tcp",
								onChange: same,
								size,
								ariaLabel: "Monitor type",
								className: "w-full",
								options: [
									{ value: "http", label: "HTTP", icon: icon(h, "BoltIcon") },
									{ value: "tcp", label: "TCP" },
									{ value: "dns", label: "DNS", isDisabled: true },
									{
										value: "grid",
										label: "",
										icon: icon(h, "BoltIcon"),
										ariaLabel: "Grid",
									},
									{
										value: "browser",
										label: "Browser",
										lockedReason: "Needs the Pro plan",
									},
								],
							}),
						),
					(h) =>
						SegmentedSelect(h, {
							value: "tcp",
							onChange: same,
							size,
							ariaLabel: "Monitor type",
							className: "w-full",
							options: [
								{ value: "http", label: "HTTP", icon: Icon(h, "BoltIcon") },
								{ value: "tcp", label: "TCP" },
								{ value: "dns", label: "DNS", isDisabled: true },
								{ value: "grid", label: "", icon: Icon(h, "BoltIcon"), ariaLabel: "Grid" },
								{ value: "browser", label: "Browser", lockedReason: "Needs the Pro plan" },
							],
						}),
				),
			).toBeNull()
		})
	}

	it("a disabled segmented select", async () => {
		const options = [
			{ value: "a", label: "A" },
			{ value: "b", label: "B" },
		] as const
		expect(
			await parityDifference(
				(h) => segmentedSelect(h, { value: "a", onChange: same, isDisabled: true, options }),
				(h) => SegmentedSelect(h, { value: "a", onChange: same, isDisabled: true, options }),
			),
		).toBeNull()
	})

	it("the multi select, picked, with and without icons, disabled", async () => {
		for (const look of [
			{},
			{ size: "sm", ariaLabel: "Regions", className: "gap-1" },
			{ isDisabled: true },
		] as const) {
			expect(
				await parityDifference(
					(h) =>
						multiSegmentedSelect(h, {
							value: ["eu"],
							onToggle: same,
							...look,
							options: [
								{ value: "us", label: "US", ariaLabel: "US", icon: icon(h, "BoltIcon") },
								{ value: "eu", label: "EU", ariaLabel: "EU" },
								{ value: "ap", label: h.span([], ["AP"]), ariaLabel: "AP", isDisabled: true },
							],
						}),
					(h) =>
						MultiSegmentedSelect(h, {
							value: ["eu"],
							onToggle: same,
							...look,
							options: [
								{ value: "us", label: "US", ariaLabel: "US", icon: Icon(h, "BoltIcon") },
								{ value: "eu", label: "EU", ariaLabel: "EU" },
								{
									value: "ap",
									label: h.span.children("AP"),
									ariaLabel: "AP",
									isDisabled: true,
								},
							],
						}),
				),
			).toBeNull()
		}
	})
})

describe("otp field parity", () => {
	for (const [name, model, look] of [
		["empty, labelled", FoldkitOtp.init({ id: "otp", length: 6 }), { label: "Verification code" }],
		[
			"part filled, labelled by a label, invalid, large",
			FoldkitOtp.init({ id: "otp", length: 6, value: "12" }),
			{ labelledBy: "otp-label", isInvalid: true, size: "lg", className: "justify-center" },
		],
		[
			"complete, alphanumeric",
			FoldkitOtp.init({
				id: "cli",
				length: 6,
				value: "AB12CD",
				validation: "alphanumeric",
				isUppercase: true,
			}),
			{ isInvalid: false },
		],
	] as const) {
		it(`the field ${name}`, async () => {
			expect(
				await parityDifference(
					(h) => {
						const config = { model, toParentMessage: same, ...look }
						const slot = (index: number) =>
							FoldkitOtp.otpFieldInput(
								h,
								config,
								index,
								index === 5 ? "ml-1" : undefined,
								index === 0 ? [] : [h.AriaLabel(`Digit ${index + 1} of 6`)],
							)
						return h.div(
							[],
							FoldkitOtp.otpField(h, config, [
								slot(0),
								slot(1),
								slot(2),
								FoldkitOtp.otpFieldSeparator(h),
								slot(3),
								slot(4),
								slot(5),
							]),
						)
					},
					(h) => {
						const config = { model, onEdit: same, ...look }
						const slot = (index: number) => {
							const input = OtpFieldInput(h, config, index, index === 5 ? "ml-1" : undefined)
							return index === 0 ? input : input.attr("aria-label", `Digit ${index + 1} of 6`)
						}
						return h.div.children(
							OtpField(h, config, [
								slot(0),
								slot(1),
								slot(2),
								OtpFieldSeparator(h),
								slot(3),
								slot(4),
								slot(5),
							]),
						)
					},
				),
			).toBeNull()
		})
	}
})

describe("control card parity", () => {
	const items: ReadonlyArray<FoldkitRadio.RadioItem> = [
		{ value: "viewer", id: "role-viewer", inputId: "role-viewer-input" },
		{ value: "admin", id: "role-admin", inputId: "role-admin-input", isDisabled: true },
	]

	it("a radio card per item, checked or not, in each tone, and nothing for an unknown value", async () => {
		for (const [value, tone] of [
			[undefined, undefined],
			["viewer", "neutral"],
			["viewer", "primary"],
			["admin", "primary"],
		] as const) {
			const config = {
				value: Option.fromUndefinedOr(value),
				items,
				onSelect: same,
				onMove: () => "Moved",
			}
			expect(
				await parityDifference(
					(h) => {
						const fk = { model: FoldkitRadio.init(value), toParentMessage: same, items }
						return FoldkitRadio.radioGroup(h, { label: "Role" }, [
							...radioCard(h, definedFields({ config: fk, value: "viewer", tone }), [
								h.span([], ["Viewer"]),
								"Reads everything",
							]),
							...radioCard(h, definedFields({ config: fk, value: "admin", tone }), ["Admin"]),
							...radioCard(h, definedFields({ config: fk, value: "nope", tone }), ["Nope"]),
						])
					},
					(h) =>
						RadioGroup(h, { label: "Role" }).children(
							RadioCard(h, { config, value: "viewer", tone }, [
								h.span.children("Viewer"),
								"Reads everything",
							]),
							RadioCard(h, { config, value: "admin", tone }, ["Admin"]),
							RadioCard(h, { config, value: "nope", tone }, ["Nope"]),
						),
				),
			).toBeNull()
		}
	})

	it("a checkbox card: unchecked, checked in each tone, disabled, with its own classes", async () => {
		for (const [isChecked, tone, inputs] of [
			[false, undefined, {}],
			[true, "neutral", { className: "self-center" }],
			[true, "primary", { ariaLabel: "Notify" }],
			[false, "primary", { isDisabled: true }],
		] as const) {
			expect(
				await parityDifference(
					(h) =>
						checkboxCard(
							h,
							definedFields({
								config: {
									model: FoldkitCheckbox.init(isChecked),
									toParentMessage: same,
									id: "notify",
									inputId: "notify-input",
									...inputs,
								},
								tone,
							}),
							[h.span([], ["Notify me"])],
						),
					(h) =>
						CheckboxCard(
							h,
							{
								checkbox: {
									id: "notify",
									inputId: "notify-input",
									isChecked,
									onToggle: "Toggled",
									...inputs,
								},
								tone,
							},
							[h.span.children("Notify me")],
						),
				),
			).toBeNull()
		}
	})
})
