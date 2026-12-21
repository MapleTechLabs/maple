import type { Html } from "effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import {
	checkboxIconStyles,
	checkboxIndicatorStyles,
	checkboxPathStyles,
	checkboxStyles,
} from "./checkbox.styles"
import { HiddenInput, labelIdOf, spaceKey } from "./Choice"
// `Checkbox` (Effect UI): a checked, unchecked or indeterminate box, as `../ui/checkbox` draws it.
// Controlled: the owner keeps `isChecked` and flips it on `onToggle` (a click or Space).
// `isIndeterminate` changes how the box reads, not what a press does.

/** The id Base UI gives a wrapping `<Label>`, which names the checkbox through `aria-labelledby`. */

const indicatorPath = (isIndeterminate: boolean) =>
	isIndeterminate ? "M5.252 12h13.496" : "M5.252 12.7 10.2 18.63 18.748 5.37"

export const labelId = labelIdOf

export type CheckboxOptions<M> = Readonly<{
	/** Base UI's `useId` for the root; the hidden input takes the next one. */
	id: string
	inputId: string
	isChecked: boolean
	onToggle: M
	isIndeterminate?: boolean | undefined
	isDisabled?: boolean | undefined
	className?: string | undefined
	/** `aria-label`, next to the label's `aria-labelledby`. */
	ariaLabel?: string | undefined
}>

const Indicator = <M>(h: Html.H<M>, state: string, isIndeterminate: boolean) =>
	h.span
		.attrs({ class: checkboxIndicatorStyles, "data-slot": "checkbox-indicator" })
		.attr(`data-${state}`, "")
		.children(
			h.svg
				.attrs({
					"aria-hidden": "true",
					class: checkboxIconStyles,
					fill: "none",
					height: "24",
					stroke: "currentColor",
					"stroke-linecap": "round",
					"stroke-linejoin": "round",
					"stroke-width": "3",
					viewBox: "0 0 24 24",
					width: "24",
					xmlns: "http://www.w3.org/2000/svg",
				})
				.children(
					h.path.attrs({
						class: checkboxPathStyles,
						d: indicatorPath(isIndeterminate),
						pathLength: "1",
					}),
				),
		)

/** The `role="checkbox"` span (chain on it) and Base UI's visually hidden native input. */
export const Checkbox = <M>(h: Html.H<M>, options: CheckboxOptions<M>) => {
	const isIndeterminate = options.isIndeterminate ?? false
	const isDisabled = options.isDisabled ?? false
	const { isChecked, onToggle } = options
	const state = isIndeterminate ? "indeterminate" : isChecked ? "checked" : "unchecked"
	const box = h.span
		.attrs({
			id: options.id,
			role: "checkbox",
			"aria-checked": isIndeterminate ? "mixed" : isChecked ? "true" : "false",
			"aria-label": options.ariaLabel,
			"aria-labelledby": labelIdOf(options.inputId),
			"aria-disabled": isDisabled ? "true" : undefined,
			"data-disabled": isDisabled ? "" : undefined,
			class: cn(checkboxStyles, options.className),
			"data-slot": "checkbox",
			tabindex: isDisabled ? "-1" : "0",
		})
		.attr(`data-${state}`, "")
		.children(state !== "unchecked" && Indicator(h, state, isIndeterminate))
	return [
		isDisabled
			? box
			: // Prevent the wrapping label's activation, which would toggle a second time.
				box
					.on("click", onToggle, { preventDefault: true })
					.on("keydown", ({ key }) => spaceKey(key, onToggle), { preventDefault: true }),
		HiddenInput(h, {
			id: options.inputId,
			type: "checkbox",
			isChecked,
			isDisabled,
			onActivate: onToggle,
		}),
	] as const
}
