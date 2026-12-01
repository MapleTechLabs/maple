// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import * as A from "../ui/autocomplete.styles"
import { MagnifierIcon, XmarkIcon } from "../ui/control-icons"
import {
	inputControlChromeStyles,
	inputControlLayoutStyles,
	inputLgStyles,
	inputStyles,
} from "../ui/input.styles"
import { type ComboboxViewParts, inputId } from "./Combobox"
import { ComboboxHiddenInput, ComboboxListPopup, DismissButton } from "./ComboboxView"
import { IconTree } from "./Icon"
import { isPopupMounted, isPopupOpen } from "./listbox-popup"

// Base UI `Autocomplete` (Effect UI), drawn as `../ui/autocomplete` draws it: a `Combobox` in
// "autocomplete" mode, its `AutocompleteInput` (input group, start addon, `Input` control) and popup.

export type FieldOptions<M> = Readonly<{
	ariaLabel?: string | undefined
	placeholder?: string | undefined
	size?: "default" | "lg" | undefined
	/** `className` of `AutocompleteInput`, on the `Input` control (the command palette's). */
	className?: string | undefined
	/** The command palette's inline list: no dismiss button, list-empty markers. */
	isInline?: boolean | undefined
	isListEmpty?: boolean | undefined
	/** `Command inline={false}` inside a dialog: the inline layout, but with the dismiss button. */
	hasDismissButton?: boolean | undefined
	/** The magnifier (default) or none. */
	hasStartAddon?: boolean | undefined
	/** `showClear`: a clear button while the input holds a value; it empties the input. */
	hasClear?: boolean | undefined
	/** A clear button that sends the caller's message instead. */
	onClear?: M | undefined
}>

/** `AutocompleteInput` with a magnifier start addon (unless `hasStartAddon: false`). */
export const AutocompleteField = <M>(
	h: Html.H<M>,
	autocomplete: ComboboxViewParts,
	options: FieldOptions<M>,
) => {
	const size = options.size ?? "default"
	const hasStartAddon = options.hasStartAddon ?? true
	const listEmpty = options.isListEmpty === true ? "" : undefined
	const isOpen = isPopupOpen(autocomplete.phase)
	const clearButton = () => {
		const button = h.button.attrs({
			type: "button",
			"aria-label": "Clear",
			class: cn(A.autocompleteInputClearStyles, A.autocompleteInputClearDefaultStyles),
			"data-slot": "autocomplete-clear",
		})
		return (
			options.onClear === undefined
				? autocomplete.clearInput(button)
				: button.on("click", options.onClear)
		).children(IconTree(h, XmarkIcon, "XmarkIcon"))
	}
	return h.div
		.key("input-group")
		.attrs({
			class: A.autocompleteInputGroupStyles,
			"data-list-empty": listEmpty,
			"data-popup-open": isOpen ? "" : undefined,
			"data-popup-side": isOpen && options.isInline !== true ? autocomplete.side : undefined,
			"data-pressed": isOpen ? "" : undefined,
			"data-slot": "autocomplete-input-group",
			role: "group",
		})
		.children(
			hasStartAddon &&
				h.div
					.attrs({
						"aria-hidden": "true",
						class: A.autocompleteStartAddonStyles,
						"data-slot": "autocomplete-start-addon",
					})
					.children(IconTree(h, MagnifierIcon, "MagnifierIcon")),
			(options.hasDismissButton ?? options.isInline !== true) &&
				isPopupMounted(autocomplete.phase) &&
				DismissButton(h),
			h.span
				.attrs({
					class: cn(
						inputControlLayoutStyles,
						inputControlChromeStyles,
						hasStartAddon && A.autocompleteInputStartAddonStyles,
						A.autocompleteInputDefaultStyles,
						options.className,
					),
					"data-size": size,
					"data-slot": "input-control",
				})
				.children(
					autocomplete
						.input(h.input, {
							slot: "autocomplete-input",
							ariaLabel: options.ariaLabel,
							placeholder: options.placeholder,
							isInline: options.isInline,
						})
						.attrs({
							class: cn(inputStyles, size === "lg" && inputLgStyles),
							"data-list-empty": listEmpty,
						}),
				),
			(options.onClear !== undefined || options.hasClear === true) &&
				autocomplete.inputValue !== "" &&
				clearButton(),
		)
}

export type AutocompleteViewInputs = Readonly<{
	items: ReadonlyArray<string>
	ariaLabel: string
	placeholder: string
	emptyText: string
	hasStartAddon?: boolean | undefined
	/** A clear button that empties the input. */
	hasClear?: boolean | undefined
}>

/** The field, then the hidden input and, while open, the list. */
export const AutocompleteView = <M>(
	h: Html.H<M>,
	autocomplete: ComboboxViewParts,
	inputs: AutocompleteViewInputs,
): Readonly<{ field: View.Content<M>; rest: View.Children<M, never> }> => ({
	field: AutocompleteField(h, autocomplete, inputs),
	rest: [
		ComboboxHiddenInput(h, autocomplete),
		isPopupMounted(autocomplete.phase) &&
			ComboboxListPopup(h, autocomplete, {
				slot: "autocomplete",
				items: inputs.items,
				emptyText: inputs.emptyText,
				anchorSelector: `[data-slot=autocomplete-input-group]:has(#${inputId(autocomplete.id)})`,
			}),
	],
})
