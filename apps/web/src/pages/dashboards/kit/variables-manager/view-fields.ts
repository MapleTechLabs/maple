// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The form's text and select fields, as the Foldkit `variables-manager/view-fields`. */
import type { View } from "effect/ui"
import {
	Field,
	FieldDescription,
	FieldError,
	type FieldIds,
	FieldInput,
	FieldLabel,
	type FieldState,
	stateOf,
} from "@maple/views/kit/Field"
import { Select, type SelectEntry, SelectView } from "@maple/views/kit/Select"
import { Textarea } from "@maple/views/kit/Textarea"
import { Array as Arr } from "effect"
import {
	type FormField,
	type H,
	type SelectKey,
	VariablesManagerMessage as Msg,
	type VariablesManagerModel,
} from "./def"

type Model = VariablesManagerModel

const FIELD_CLASS = "items-stretch gap-1.5"
const IDLE: FieldState = {
	isInvalid: false,
	isDirty: false,
	isFilled: false,
	isFocused: false,
	isTouched: false,
}

export const idsOf = (id: string, name: string, withDescription = false): FieldIds => {
	const base = `${id}-${name}`
	const ids = { control: base, label: `${base}-label`, error: `${base}-error` }
	return withDescription ? { ...ids, description: `${base}-description` } : ids
}

export type TextFieldOptions = Readonly<{
	field: FormField
	label: string
	placeholder: string
	isInvalid?: boolean
	/** Shown under the input: the field error, else the description. */
	error?: string | null
	description?: ReadonlyArray<View.Content<Msg> | string> | null
	isTextarea?: boolean
	autoFocus?: boolean
}>

export const TextField = (h: H, id: string, model: Model, options: TextFieldOptions) => {
	const fieldModel = model.fields[options.field]
	const isInvalid = options.isInvalid ?? false
	// Only the input is invalid (`aria-invalid`); the field root is not.
	const state = stateOf(fieldModel, false)
	const error = options.error ?? null
	const description = error === null ? (options.description ?? null) : null
	const ids = idsOf(id, options.field, description !== null)
	const field = options.field
	const control =
		options.isTextarea === true
			? Textarea(h, { id: ids.control, className: "min-h-16 text-base sm:text-xs" })
					.attrs({ placeholder: options.placeholder, "aria-labelledby": ids.label })
					.value(fieldModel.value)
					.on("input", ({ value }) => Msg.ChangedField({ field, value }))
					.on("focus", Msg.FocusedField({ field }))
					.on("blur", Msg.BlurredField({ field }))
			: FieldInput(h, { ids, state, size: "sm" })
					.attrs({
						placeholder: options.placeholder,
						"aria-describedby": error !== null ? ids.error : ids.description,
						"aria-invalid": isInvalid ? "true" : undefined,
						autofocus: options.autoFocus === true ? "" : undefined,
					})
					.value(fieldModel.value)
					.on("input", ({ value }) => Msg.ChangedField({ field, value }))
					.on("focus", Msg.FocusedField({ field }))
					.on("blur", Msg.BlurredField({ field }))
	return Field(h, { className: FIELD_CLASS, state }).children(
		FieldLabel(h, { ids, state, className: "text-xs" }).children(options.label),
		control,
		error !== null
			? FieldError(h, { ids, state, className: "text-2xs" }).children(error)
			: description !== null &&
					FieldDescription(h, { ids, state, className: "text-2xs" }).children(description),
	)
}

export const SelectField = (
	h: H,
	id: string,
	model: Model,
	options: Readonly<{
		key: SelectKey
		selectId: string
		label: string
		entries: ReadonlyArray<SelectEntry>
	}>,
) => {
	const ids = idsOf(id, options.key)
	const { key } = options
	return Select(h, {
		key: `${id}-${key}`,
		props: { id: options.selectId, value: model.selects[key], entries: options.entries },
		onEmit: { ChangedValue: ({ value }) => Msg.PickedSelect({ key, value }) },
		view: (select) =>
			Field(h, { className: FIELD_CLASS, state: IDLE }).children(
				FieldLabel(h, { ids, state: IDLE, className: "text-xs" }).children(options.label),
				...SelectView(h, select, { entries: options.entries, size: "sm", labelledBy: ids.label }),
			),
	})
}

export const itemsOf = (
	items: ReadonlyArray<{ readonly value: string; readonly label: string }>,
): ReadonlyArray<SelectEntry> => Arr.map(items, (item) => ({ _tag: "Item", item }))
