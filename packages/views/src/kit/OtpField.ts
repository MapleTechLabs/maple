// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { View } from "effect/ui"
import { UiSchema } from "effect/ui"
import { Html, HtmlCommand } from "effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { Number as Num, Array as Arr, Option, Schema, String as Str } from "effect"
import {
	activeIndex,
	INPUT_MODE,
	isComplete,
	type Model,
	normalize,
	SLOT_PATTERN,
	slotId,
	valueOf,
} from "./otp-field.helpers"
import { otpFieldInputStyles, otpFieldSeparatorStyles, otpFieldStyles } from "./otp-field.styles"
import { VISUALLY_HIDDEN_STYLE } from "./Choice"
import { Separator } from "./Display"
import { styleText } from "./style-text"

// Base UI `OTPField` (Effect UI), drawn as `../ui/otp-field` draws it: one character per slot.
// The owner keeps the field's `Model` (`init`) and folds each `OtpEdit` with `applyOtpEdit`:
// typing fills from the slot and moves focus on, Backspace on an empty slot clears the previous one.

export { init, isComplete, Model, slotId, Validation, valueOf } from "./otp-field.helpers"

/** What a slot reports: text typed or pasted into it, or Backspace on it while empty. */
export const OtpEdit = UiSchema.TaggedEnum({
	EnteredText: { index: Schema.Finite, text: Schema.String },
	PressedBackspace: { index: Schema.Finite },
})
export type OtpEdit = typeof OtpEdit.Type

/** Each slot's ref, `.at(fieldId).at(index)`. */
export const OtpSlotRef = Html.ref("OtpSlot", "input")

/** Focuses slot `index` of the field `id`, then sends `message`. */
export const focusOtpSlot = <M>(id: string, index: number, message: M) =>
	HtmlCommand.focus(OtpSlotRef.at(id).at(index), () => message)

/** The field after an edit, and the slot to focus next (none when the edit leaves focus put). */
export const applyOtpEdit = (
	model: Model,
	edit: OtpEdit,
): Readonly<{ model: Model; focus: Option.Option<number> }> => {
	const clamp = (index: number) =>
		Num.ReducerMax.combine(0, Num.ReducerMin.combine(index, Num.decrement(model.slots.length)))
	if (edit._tag === "PressedBackspace") {
		const { index } = edit
		if (model.slots[index] !== "" || index === 0) return { model, focus: Option.none() }
		return {
			model: {
				...model,
				slots: Arr.map(model.slots, (slot, i) => (i === Num.decrement(index) ? "" : slot)),
			},
			focus: Option.some(clamp(Num.decrement(index))),
		}
	}
	const { index, text } = edit
	const normalized = normalize(model, text)
	const digits = Arr.take(
		normalized === "" ? [] : Str.split("")(normalized),
		Num.subtract(model.slots.length, index),
	)
	if (digits.length === 0) {
		return {
			model: { ...model, slots: Arr.map(model.slots, (slot, i) => (i === index ? "" : slot)) },
			focus: Option.none(),
		}
	}
	return {
		model: {
			...model,
			slots: Arr.map(model.slots, (slot, i) =>
				i >= index && i < Num.sum(index, digits.length)
					? (digits[Num.subtract(i, index)] ?? slot)
					: slot,
			),
		},
		focus: Option.some(clamp(Num.sum(index, digits.length))),
	}
}

export type OtpFieldConfig<M> = Readonly<{
	model: Model
	onEdit: (edit: OtpEdit) => M
	/** The group's `aria-label`, or `labelledBy`: the id of a `<Label>` naming the field. */
	label?: string | undefined
	labelledBy?: string | undefined
	/** `aria-invalid` on the group. */
	isInvalid?: boolean | undefined
	size?: "default" | "lg" | undefined
	className?: string | undefined
}>

/** Base UI's `data-complete` / `data-filled` state attributes. */
const fillAttributes = (model: Model, isFilled: boolean) => ({
	"data-complete": isComplete(model) ? "" : undefined,
	"data-filled": isFilled ? "" : undefined,
})

/** `<OTPField>`: the slot group (its children are the caller's slots and separators), then Base UI's hidden input holding the whole code. */
export const OtpField = <M, const C extends View.Children<M>>(
	h: Html.H<M>,
	config: OtpFieldConfig<M>,
	children: C,
) => {
	const { model } = config
	const length = model.slots.length
	return [
		h.div
			.attrs({
				"aria-label": config.label,
				"aria-invalid": Option.getOrUndefined(
					Option.map(Option.fromUndefinedOr(config.isInvalid), (isInvalid) =>
						isInvalid ? "true" : "false",
					),
				),
				"aria-labelledby": config.labelledBy,
				class: cn(otpFieldStyles, config.className),
				...fillAttributes(
					model,
					Arr.some(model.slots, (slot) => slot !== ""),
				),
				"data-size": config.size ?? "default",
				"data-slot": "otp-field",
				role: "group",
			})
			.children(children),
		h.input
			.attrs({
				"aria-hidden": "true",
				autocomplete: "one-time-code",
				id: `${model.id}-hidden-input`,
				inputmode: INPUT_MODE[model.validation],
				maxlength: String(length),
				minlength: String(length),
				pattern: `${SLOT_PATTERN[model.validation]}{${length}}`,
				style: styleText(VISUALLY_HIDDEN_STYLE),
				tabindex: "-1",
				type: "text",
			})
			.value(valueOf(model)),
	] as const
}

/** The input for slot `index`. Chain `.attr("aria-label", ...)` on the slots after the first to name their position. */
export const OtpFieldInput = <M>(
	h: Html.H<M>,
	config: OtpFieldConfig<M>,
	index: number,
	className?: string,
) => {
	const { model } = config
	const length = model.slots.length
	const slot = model.slots[index] ?? ""
	return (
		h.input
			.ref(OtpSlotRef.at(model.id).at(index))
			.attrs({
				"aria-invalid": config.isInvalid === true ? "true" : undefined,
				"aria-labelledby": index === 0 ? config.labelledBy : undefined,
				autocomplete: index === 0 ? "one-time-code" : "off",
				autocorrect: "off",
				class: cn(otpFieldInputStyles, className),
				...fillAttributes(model, slot !== ""),
				"data-length": String(length),
				"data-slot": "otp-field-input",
				enterkeyhint: index === Num.decrement(length) ? "done" : "next",
				id: slotId(model.id, index),
				inputmode: INPUT_MODE[model.validation],
				maxlength: index === 0 ? String(length) : undefined,
				pattern: `${SLOT_PATTERN[model.validation]}{1}`,
				spellcheck: "false",
				tabindex: index === activeIndex(model) ? "0" : "-1",
				type: "text",
			})
			.value(slot)
			.on("input", ({ value }) => config.onEdit(OtpEdit.EnteredText({ index, text: value })))
			// Only an empty slot's Backspace is ours; a filled slot deletes its character natively.
			.on(
				"keydown",
				({ key }) =>
					key === "Backspace" && slot === "" && index > 0
						? config.onEdit(OtpEdit.PressedBackspace({ index }))
						: undefined,
				{ preventDefault: true },
			)
	)
}

/** `<OTPFieldSeparator>`: a short horizontal rule between slot groups. */
export const OtpFieldSeparator = <M>(h: Html.H<M>, className?: string) =>
	Separator(h, "horizontal", cn(otpFieldSeparatorStyles, className))
