import { cn } from "@maple/ui/lib/utils"
import { eyebrowVariants } from "./eyebrow.styles"
import { Schema } from "effect"
import { type FieldState } from "./input.helpers"

// The framework-free part of `./field`: what Effect UI code takes from it.

// `Field`: a form control with its label, description and error, and the Base UI field state they share.

export type { FieldState } from "./input.helpers"

/**
 * An uncontrolled Base UI field's state (`defaultValue`): what it holds, whether it has focus
 * and whether it was ever blurred. `stateOf` derives the `data-*` state every part mirrors.
 */

export const Model = Schema.Struct({
	initialValue: Schema.String,
	value: Schema.String,
	isFocused: Schema.Boolean,
	isTouched: Schema.Boolean,
})
export type Model = typeof Model.Type

export const init = (value = ""): Model => ({
	initialValue: value,
	value,
	isFocused: false,
	isTouched: false,
})

export const stateOf = (model: Model, isInvalid: boolean): FieldState => ({
	isInvalid,
	isDirty: model.value !== model.initialValue,
	isFilled: model.value !== "",
	isFocused: model.isFocused,
	isTouched: model.isTouched,
})

/** Base UI `useId`s of a field's parts; `description` only when a `FieldDescription` renders. */
export type FieldIds = Readonly<{ control: string; label: string; error: string; description?: string }>

// The eyebrow look on a field label (a dense editor rail).
export const EYEBROW_LABEL = cn(eyebrowVariants({ variant: "label" }), "sm:text-xs sm:leading-normal")

/** The ids Base UI lists in the control's `aria-describedby`: the description, then a shown error. */
export const describedBy = (ids: FieldIds, state: FieldState): ReadonlyArray<string> => [
	...(ids.description === undefined ? [] : [ids.description]),
	...(state.isInvalid ? [ids.error] : []),
]
