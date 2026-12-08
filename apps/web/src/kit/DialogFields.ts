// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "effect/ui/html"
import { FieldDescription, FieldError, FieldInput, FieldLabel, type FieldIds } from "@maple/views/kit/Field"
import { Label } from "@maple/views/kit/Label"
import { VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import type { FieldState } from "@maple/views/kit/input.helpers"
import { Array as Arr, Option } from "effect"
import type { MatcherField, TypedMatchers } from "../pages/alerts/model/shared/matcher-fields"

// The alerts dialogs' fields (Effect UI), as `page/alerts/shared/matcher-fields`: a label for a
// control the text field doesn't draw, a help line, a labelled text field and the matcher fields.

const stateOf = (value: string, isInvalid = false): FieldState => ({
	isInvalid,
	isDirty: false,
	isFilled: value !== "",
	isFocused: false,
	isTouched: false,
})

/** A dialog field's label for a control the text field doesn't draw (chips, a segmented choice). */
export const DialogLabel = <M>(
	h: Html.H<M>,
	options: Readonly<{ id: string; htmlFor?: string }>,
	text: string,
) => Label(h, { className: "text-xs" }).attrs({ id: options.id, for: options.htmlFor }).children(text)

/** A line of help under a group of dialog fields, in the face a field's own description uses. */
export const DialogHelp = <M>(h: Html.H<M>, id: string, text: string) =>
	FieldDescription(h, {
		ids: { control: id, label: id, error: id, description: id },
		state: stateOf(""),
	}).children(text)

export type DialogTextFieldOptions<M> = Readonly<{
	idPrefix: string
	name: string
	label: string
	value: string
	placeholder: string
	onInput: (value: string) => M
	type?: string
	description?: string
	error?: Option.Option<string>
	isDisabled?: boolean | undefined
}>

/** A labelled dialog text field with an optional description and error; `idPrefix` keeps ids unique. */
export const DialogTextField = <M>(h: Html.H<M>, options: DialogTextFieldOptions<M>) => {
	const base = `${options.idPrefix}-${options.name}`
	const ids: FieldIds =
		options.description === undefined
			? { control: base, label: `${base}-label`, error: `${base}-error` }
			: {
					control: base,
					label: `${base}-label`,
					error: `${base}-error`,
					description: `${base}-description`,
				}
	const error = options.error ?? Option.none()
	const state = stateOf(options.value, Option.isSome(error))
	return VStack(h, { gap: "1.5" }).children(
		FieldLabel(h, { ids, className: "text-xs", state }).children(options.label),
		// A bare `disabled`, as the Foldkit field set it: not Base UI's `data-disabled` state.
		FieldInput(h, { ids, state })
			.attrs({
				value: options.value,
				placeholder: options.placeholder,
				autocomplete: "off",
				type: options.type,
			})
			.disabled(options.isDisabled === true)
			.on("input", ({ value }) => options.onInput(value)),
		options.description !== undefined &&
			FieldDescription(h, { ids, state }).children(options.description),
		Option.match(error, {
			onNone: () => undefined,
			onSome: (message) => FieldError(h, { ids, state }).attr("role", "alert").children(message),
		}),
	)
}

const MATCHER_FIELDS: ReadonlyArray<{ field: MatcherField; label: string; placeholder: string }> = [
	{ field: "services", label: "Services", placeholder: "checkout, payments" },
	{ field: "environments", label: "Environments", placeholder: "production" },
	{ field: "tags", label: "Tags", placeholder: "database" },
]

/** The services, environments and tags fields, then how they combine. */
export const MatcherFields = <M>(
	h: Html.H<M>,
	options: Readonly<{
		idPrefix: string
		typed: TypedMatchers
		onInput: (field: MatcherField, value: string) => M
		isDisabled?: boolean
	}>,
) => [
	...Arr.map(MATCHER_FIELDS, ({ field, label, placeholder }) =>
		DialogTextField(h, {
			idPrefix: options.idPrefix,
			name: field,
			label,
			value: options.typed[field],
			placeholder,
			onInput: (value) => options.onInput(field, value),
			isDisabled: options.isDisabled,
		}),
	),
	Typography(h, { size: "xs", tone: "muted" }).children(
		"Fill in at least one. Every listed field must match: a rule's services and environments all listed, and one of its tags.",
	),
]
