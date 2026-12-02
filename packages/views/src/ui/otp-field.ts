import { cn } from "@maple/ui/lib/utils"
import { otpFieldInputStyles, otpFieldSeparatorStyles, otpFieldStyles } from "./otp-field.styles"
import { Effect, Option, Schema, Array as Arr, String as Str } from "effect"
import { Command, Dom, type Update } from "foldkit"
import type { Attribute, Html, HtmlBuilder } from "foldkit/html"
import { defineMessageUnion } from "@maple/views/data/tagged-union"
import { modifyFields } from "@maple/views/data/struct"
import { VISUALLY_HIDDEN_STYLE } from "./choice"
import { separator } from "./display"
import {
	valueOf,
	Model,
	slotId,
	normalize,
	isComplete,
	activeIndex,
	SLOT_PATTERN,
	INPUT_MODE,
} from "./otp-field.helpers"
export {
	valueOf,
	Model,
	Validation,
	slotId,
	normalize,
	REJECTED,
	isComplete,
	init,
	activeIndex,
	SLOT_PATTERN,
	INPUT_MODE,
} from "./otp-field.helpers"

export const Message = /* @__PURE__ */ defineMessageUnion({
	EnteredText: { index: Schema.Finite, text: Schema.String },
	PressedBackspace: { index: Schema.Finite },
	CompletedFocusSlot: {},
})
export type Message = typeof Message.Type

export const FocusSlot = /* @__PURE__ */ Command.define("FocusOtpSlot", {
	args: { id: Schema.String },
	messages: [Message.CompletedFocusSlot],
	execute: ({ id }) =>
		Dom.focus(`#${CSS.escape(id)}`).pipe(Effect.ignore, Effect.as(Message.CompletedFocusSlot())),
})

const focusSlot = (model: Model, index: number) =>
	FocusSlot({ id: slotId(model.id, Math.max(0, Math.min(index, model.slots.length - 1))) })

export const update = (model: Model, message: Message): Update.Return<Model, Message> =>
	Message.match<Update.Return<Model, Message>>(message, {
		EnteredText: ({ index, text }) => {
			const normalized = normalize(model, text)
			// Str.split("") keeps one empty string for "", where the native split gave no characters.
			const digits = (normalized === "" ? [] : Str.split("")(normalized)).slice(
				0,
				model.slots.length - index,
			)
			if (digits.length === 0) {
				return {
					model: modifyFields(model, {
						slots: (slots) => Arr.map(slots, (slot, i) => (i === index ? "" : slot)),
					}),
				}
			}
			return {
				model: modifyFields(model, {
					slots: (slots) =>
						Arr.map(slots, (slot, i) =>
							i >= index && i < index + digits.length ? (digits[i - index] ?? slot) : slot,
						),
				}),
				commands: [focusSlot(model, index + digits.length)],
			}
		},
		PressedBackspace: ({ index }) => {
			if (model.slots[index] !== "" || index === 0) return { model }
			return {
				model: modifyFields(model, {
					slots: (slots) => Arr.map(slots, (slot, i) => (i === index - 1 ? "" : slot)),
				}),
				commands: [focusSlot(model, index - 1)],
			}
		},
		CompletedFocusSlot: () => ({ model }),
	})

export type OtpFieldViewConfig<ParentMessage> = Readonly<{
	model: Model
	toParentMessage: (message: Message) => ParentMessage
	/** The group's `aria-label`, or `labelledBy`: the id of a `<Label>` naming the field. */
	label?: string
	labelledBy?: string
	/** `aria-invalid` on the group. */
	isInvalid?: boolean
	size?: "default" | "lg"
	className?: string
}>

/** Base UI's `data-complete` / `data-filled` state attributes. */
const fillAttributes = <M>(h: HtmlBuilder<M>, model: Model, isFilled: boolean) => [
	...(isComplete(model) ? [h.DataAttribute("complete", "")] : []),
	...(isFilled ? [h.DataAttribute("filled", "")] : []),
]

/** `<OTPField>`: the slot group, then Base UI's hidden input holding the whole code. */
export const otpField = <ParentMessage>(
	h: HtmlBuilder<ParentMessage>,
	config: OtpFieldViewConfig<ParentMessage>,
	children: ReadonlyArray<Html>,
): ReadonlyArray<Html> => {
	const length = config.model.slots.length
	return [
		h.div(
			[
				...(config.label === undefined ? [] : [h.AriaLabel(config.label)]),
				...(config.isInvalid === undefined ? [] : [h.AriaInvalid(config.isInvalid)]),
				...(config.labelledBy === undefined ? [] : [h.AriaLabelledBy(config.labelledBy)]),
				h.Class(cn(otpFieldStyles, config.className)),
				...fillAttributes(
					h,
					config.model,
					Arr.some(config.model.slots, (slot) => slot !== ""),
				),
				h.DataAttribute("size", config.size ?? "default"),
				h.DataAttribute("slot", "otp-field"),
				h.Role("group"),
			],
			children,
		),
		h.input([
			h.AriaHidden(true),
			h.Autocomplete("one-time-code"),
			h.Id(`${config.model.id}-hidden-input`),
			h.InputMode(INPUT_MODE[config.model.validation]),
			h.Maxlength(length),
			h.Attribute("minlength", String(length)),
			h.Pattern(`${SLOT_PATTERN[config.model.validation]}{${length}}`),
			h.Style(VISUALLY_HIDDEN_STYLE),
			h.Tabindex(-1),
			h.Type("text"),
			h.Value(valueOf(config.model)),
		]),
	]
}

/** The input for slot `index`. */
export const otpFieldInput = <ParentMessage>(
	h: HtmlBuilder<ParentMessage>,
	config: OtpFieldViewConfig<ParentMessage>,
	index: number,
	className?: string,
	/** `<OTPFieldInput aria-label>`: the slots after the first name their position. */
	attributes: ReadonlyArray<Attribute<ParentMessage>> = [],
): Html => {
	const { model, toParentMessage } = config
	const length = model.slots.length
	const slot = model.slots[index] ?? ""
	return h.input([
		...(index === 0 && config.labelledBy !== undefined ? [h.AriaLabelledBy(config.labelledBy)] : []),
		...attributes,
		h.Autocomplete(index === 0 ? "one-time-code" : "off"),
		h.Autocorrect("off"),
		h.Class(cn(otpFieldInputStyles, className)),
		...fillAttributes(h, model, slot !== ""),
		h.DataAttribute("length", String(length)),
		h.DataAttribute("slot", "otp-field-input"),
		h.EnterKeyHint(index === length - 1 ? "done" : "next"),
		h.Id(slotId(model.id, index)),
		h.InputMode(INPUT_MODE[model.validation]),
		...(index === 0 ? [h.Maxlength(length)] : []),
		h.Pattern(`${SLOT_PATTERN[model.validation]}{1}`),
		h.Spellcheck(false),
		h.Tabindex(index === activeIndex(model) ? 0 : -1),
		h.Type("text"),
		h.Value(slot),
		h.OnInput((text) => toParentMessage(Message.EnteredText({ index, text }))),
		// Only an empty slot's Backspace is ours; a filled slot deletes its digit natively.
		h.OnKeyDownPreventDefault((key) =>
			key === "Backspace" && slot === "" && index > 0
				? Option.some(toParentMessage(Message.PressedBackspace({ index })))
				: Option.none(),
		),
	])
}

/** `<OTPFieldSeparator>`: a short horizontal rule between slot groups. */
export const otpFieldSeparator = <M>(h: HtmlBuilder<M>, className?: string): Html =>
	separator(h, "horizontal", cn(otpFieldSeparatorStyles, className))
