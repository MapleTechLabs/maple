import { cn } from "@maple/ui/lib/utils"
import { inputLgStyles, inputSearchStyles, inputSmStyles, inputStyles } from "./input.styles"

// The framework-free part of `./input`: what Effect UI code takes from it.

// `Input`: the single-line text input, in the kit's sizes, carrying its field's state as data attributes.

/** Base UI's field state, which it mirrors as data attributes on every field part. */
export type FieldState = Readonly<{
	isInvalid: boolean
	isDirty: boolean
	isFilled: boolean
	isFocused: boolean
	isTouched: boolean
}>

export type InputSize = "sm" | "default" | "lg"

/** The inner `<input>` classes, shared with Combobox and Autocomplete. */
export const inputControlClassName = (size: InputSize, type?: string, controlClassName?: string): string =>
	cn(
		inputStyles,
		size === "sm" && inputSmStyles,
		size === "lg" && inputLgStyles,
		type === "search" && inputSearchStyles,
		controlClassName,
	)
