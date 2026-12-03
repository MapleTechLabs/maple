// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Array as Arr } from "effect"
import { type DraftField, DataSourcesTabMessage as Msg } from "./model"
import type { Html } from "@effect/ui/html"
import {
	Field,
	FieldDescription,
	FieldError,
	type FieldIds,
	FieldInput,
	FieldLabel,
	type FieldState,
} from "@maple/views/kit/Field"

// One labelled text input of the connect form, with its hint and error.

type H = Html.H<Msg>

export const ids = (name: string): FieldIds => ({
	control: `data-source-${name}`,
	label: `data-source-${name}-label`,
	error: `data-source-${name}-error`,
	description: `data-source-${name}-description`,
})

/** A raw control's `aria-describedby`: its hint, then a shown error, as the kit's `input` sets it. */
export const describedByOf = (fieldIds: FieldIds, hasError: boolean): string =>
	Arr.join(
		[
			...(fieldIds.description === undefined ? [] : [fieldIds.description]),
			...(hasError ? [fieldIds.error] : []),
		],
		" ",
	)

export const stateOf = (value: string, error: string | undefined): FieldState => ({
	isInvalid: error !== undefined,
	isDirty: false,
	isFilled: value !== "",
	isFocused: false,
	isTouched: false,
})

export type TextFieldOptions = Readonly<{
	name: DraftField
	label: string
	value: string
	error: string | undefined
	description?: string
	placeholder?: string
	type?: string
	isDisabled: boolean
}>

export const textField = (h: H, options: TextFieldOptions) => {
	const state = stateOf(options.value, options.error)
	const fieldIds = ids(options.name)
	return Field(h, { state }).children(
		FieldLabel(h, { ids: fieldIds, state }).children(options.label),
		FieldInput(h, { ids: fieldIds, state, isDisabled: options.isDisabled })
			.attrs({
				type: !(options.type === undefined) ? options.type : undefined,
				placeholder: !(options.placeholder === undefined) ? options.placeholder : undefined,
			})
			.value(options.value)
			.on("input", ({ value }) => Msg.ChangedField({ field: options.name, value })),
		options.description === undefined
			? []
			: [FieldDescription(h, { ids: fieldIds, state }).children(options.description)],
		options.error === undefined ? [] : [FieldError(h, { ids: fieldIds, state }).children(options.error)],
	)
}
