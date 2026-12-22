import type { View } from "effect/ui"
import { UiSchema } from "effect/ui"
import { Html, HtmlCommand } from "effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { Number as Num, Array as Arr, Option, Schema, String as Str } from "effect"
import { otpFieldInputStyles, otpFieldSeparatorStyles, otpFieldStyles } from "./otp-field.styles"
import { VISUALLY_HIDDEN_STYLE } from "./Choice"
import { Separator } from "./Display"
import { styleText } from "./style-text"
// Base UI `OTPField` (Effect UI), drawn as `../ui/otp-field` draws it: one character per slot.
// The owner keeps the field's `Model` (`init`) and folds each `OtpEdit` with `applyOtpEdit`:
// typing fills from the slot and moves focus on, Backspace on an empty slot clears the previous one.
/** What a slot reports: text typed or pasted into it, or Backspace on it while empty. */

/**
 * Base UI `OTPField`: one digit per slot. Typing fills from the slot and moves focus on,
 * Backspace on an empty slot clears the previous one. The hidden input carries the joined code.
 */

/** Base UI's `validationType`: which characters a slot accepts. */
export const Validation = Schema.Literals(["numeric", "alphanumeric"])
export type Validation = typeof Validation.Type

export const Model = Schema.Struct({
	id: Schema.String,
	slots: Schema.Array(Schema.String),
	validation: Validation,
	/** `normalizeValue={(value) => value.toUpperCase()}`. */
	isUppercase: Schema.Boolean,
})
export type Model = typeof Model.Type

export const init = (config: {
	id: string
	length: number
	value?: string
	validation?: Validation
	isUppercase?: boolean
}): Model => ({
	id: config.id,
	slots: Array.from({ length: config.length }, (_, index) => config.value?.[index] ?? ""),
	validation: config.validation ?? "numeric",
	isUppercase: config.isUppercase ?? false,
})

/** Every slot is filled (Base UI's `complete` state). */
export const isComplete = (model: Model): boolean => Arr.every(model.slots, (slot) => slot !== "")

const REJECTED = { numeric: /\D/g, alphanumeric: /[^a-zA-Z0-9]/g } as const
const SLOT_PATTERN = { numeric: "\\d", alphanumeric: "[a-zA-Z0-9]" } as const
const INPUT_MODE = { numeric: "numeric", alphanumeric: "text" } as const

const normalize = (model: Model, text: string): string => {
	const valid = Str.replace(REJECTED[model.validation], "")(text)
	return model.isUppercase ? Str.toUpperCase(valid) : valid
}

export const valueOf = (model: Model): string => Arr.join(model.slots, "")

/** Base UI ids: the first slot is the field id, the rest `<id>-<n>`. */
export const slotId = (id: string, index: number): string =>
	index === 0 ? id : `${id}-${Num.increment(index)}`

/** The roving tab stop: the first empty slot, else the last. */
const activeIndex = (model: Model): number => {
	const empty = model.slots.indexOf("")
	return empty === -1 ? Num.decrement(model.slots.length) : empty
}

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
				// Room for a pasted code's separators (`ABCD-1234`): the browser cuts a paste to this.
				maxlength: index === 0 ? String(Num.multiply(length, 2)) : undefined,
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
