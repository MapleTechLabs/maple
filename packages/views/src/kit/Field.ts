// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "@effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { Array as Arr } from "effect"
import { describedBy, EYEBROW_LABEL, type FieldIds, type Model } from "../ui/field.helpers"
import { fieldDescriptionStyles, fieldErrorStyles, fieldLabelStyles, fieldStyles } from "../ui/field.styles"
import { type FieldState, fieldStateAttrs, Input, type InputOptions } from "./Input"

// `Field` (Effect UI): a form control with its label, description and error, and the Base UI
// field state they share, as `../ui/field` draws them. The owner keeps the field's `Model`
// (`init`, `stateOf`) and moves it with `changedValue`, `focusedControl` and `blurredControl`.

export { type FieldIds, type FieldState, init, Model, stateOf } from "../ui/field.helpers"

/** The control's `input`: the new value. */
export const changedValue = (model: Model, value: string): Model => ({ ...model, value })

/** The control's `focus`. */
export const focusedControl = (model: Model): Model => ({ ...model, isFocused: true })

/** The control's `blur`: it loses focus and counts as touched. */
export const blurredControl = (model: Model): Model => ({ ...model, isFocused: false, isTouched: true })

/** Base UI `Field.Root`. */
export const Field = <M>(
	h: Html.H<M>,
	options: Readonly<{ className?: string | undefined; state: FieldState }>,
) =>
	h.div.attrs({
		"data-slot": "field",
		class: cn(fieldStyles, options.className),
		...fieldStateAttrs(options.state),
	})

/** Base UI `Field.Label`, wired to the control by id. */
export const FieldLabel = <M>(
	h: Html.H<M>,
	options: Readonly<{
		ids: FieldIds
		className?: string | undefined
		state: FieldState
		isEyebrow?: boolean | undefined
	}>,
) =>
	h.label.attrs({
		id: options.ids.label,
		for: options.ids.control,
		"data-slot": "field-label",
		class: cn(fieldLabelStyles, options.isEyebrow === true && EYEBROW_LABEL, options.className),
		...fieldStateAttrs(options.state),
	})

/** A field label with no control of its own: it names what follows (a chip list, a list of rows). */
export const FieldGroupLabel = <M>(
	h: Html.H<M>,
	options: Readonly<{ className?: string | undefined; isEyebrow?: boolean | undefined }> = {},
) =>
	h.label.attrs({
		class: cn(fieldLabelStyles, options.isEyebrow === true && EYEBROW_LABEL, options.className),
		"data-slot": "field-label",
	})

/**
 * An input inside a Base UI field, labelled and described by its parts. The builder is the
 * `<input>`: `.value(model.value).on("input", ...).on("focus", ...).on("blur", ...)`.
 */
export const FieldInput = <M>(
	h: Html.H<M>,
	options: Readonly<{
		ids: FieldIds
		state: FieldState
		/** Lands on the control wrapper. */
		className?: string | undefined
		/** Base UI's `disabled`: shown, not editable (a form whose save is in flight). */
		isDisabled?: boolean | undefined
		size?: InputOptions["size"]
	}>,
) => {
	const described = describedBy(options.ids, options.state)
	return Input(h, {
		id: options.ids.control,
		size: options.size,
		fieldState: options.state,
		className: options.className,
		isDisabled: options.isDisabled,
	}).attrs({
		"aria-labelledby": options.ids.label,
		"aria-invalid": options.state.isInvalid ? "true" : undefined,
		"aria-describedby": described.length === 0 ? undefined : Arr.join(described, " "),
	})
}

/** Base UI `Field.Description`. */
export const FieldDescription = <M>(
	h: Html.H<M>,
	options: Readonly<{ ids: FieldIds; className?: string | undefined; state: FieldState }>,
) =>
	h.p.attrs({
		id: options.ids.description,
		"data-slot": "field-description",
		class: cn(fieldDescriptionStyles, "font-prose", options.className),
		...fieldStateAttrs(options.state),
	})

/** Base UI `Field.Error` with `match`: always shown while rendered. Callers add `role="alert"`. */
export const FieldError = <M>(
	h: Html.H<M>,
	options: Readonly<{ ids: FieldIds; className?: string | undefined; state: FieldState }>,
) =>
	h.div.attrs({
		id: options.ids.error,
		"data-slot": "field-error",
		class: cn(fieldErrorStyles, "font-prose", options.className),
		...fieldStateAttrs(options.state),
	})

/** A field-error line not tied to one control's ids: an error that belongs to a whole editor. */
export const FieldErrorText = <M>(h: Html.H<M>, options: Readonly<{ className?: string | undefined }> = {}) =>
	h.div.attrs({ class: cn(fieldErrorStyles, options.className), "data-slot": "field-error" })
