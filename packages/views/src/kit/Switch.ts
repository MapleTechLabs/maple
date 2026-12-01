// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "@effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { switchStyles, switchThumbStyles } from "../ui/switch.styles"
import { HiddenInput, labelIdOf, spaceKey } from "./Choice"

// `Switch` (Effect UI): on or off, with a thumb and a visually hidden checkbox, as `../ui/switch`.
// Controlled: the owner keeps `isChecked` and flips it on `onToggle` (a click or Space).

export const labelId = labelIdOf

export type SwitchControlOptions<M> = Readonly<{
	/** Base UI's `useId` for the root; the hidden input takes the next one. */
	id: string
	inputId: string
	isChecked: boolean
	isDisabled?: boolean | undefined
	ariaLabel?: string | undefined
	labelledBy?: string | undefined
	describedBy?: string | undefined
	/** The enclosing Base UI field's `data-filled`. */
	isFilled?: boolean | undefined
	className?: string | undefined
	/** Omitted for a switch that only shows a state. */
	onToggle?: M | undefined
}>

/** `<Switch>`: the `role="switch"` span (chain on it), its thumb, and the hidden native checkbox. */
export const SwitchControl = <M>(h: Html.H<M>, options: SwitchControlOptions<M>) => {
	const isDisabled = options.isDisabled ?? false
	const { isChecked } = options
	const toggled = isDisabled ? undefined : options.onToggle
	const stateAttributes = {
		[isChecked ? "data-checked" : "data-unchecked"]: "",
		"data-disabled": isDisabled ? "" : undefined,
		"data-filled": (options.isFilled ?? false) ? "" : undefined,
	}
	const root = h.span
		.attrs({
			id: options.id,
			role: "switch",
			"aria-checked": isChecked ? "true" : "false",
			"aria-label": options.ariaLabel,
			"aria-labelledby": options.labelledBy,
			"aria-describedby": options.describedBy,
			"aria-disabled": isDisabled ? "true" : undefined,
			class: cn(switchStyles, options.className),
			"data-slot": "switch",
			tabindex: isDisabled ? "-1" : "0",
		})
		.attrs(stateAttributes)
		.children(
			h.span
				.attrs({ class: cn(switchThumbStyles), "data-slot": "switch-thumb" })
				.attrs(stateAttributes),
		)
	return [
		toggled === undefined
			? root
			: root
					.on("click", toggled, { preventDefault: true })
					.on("keydown", ({ key }) => spaceKey(key, toggled), { preventDefault: true }),
		HiddenInput(h, {
			id: options.inputId,
			type: "checkbox",
			isChecked,
			isDisabled,
			onActivate: toggled,
		}).attr("aria-describedby", options.describedBy),
	] as const
}

/** A `<Switch>` labelled by the wrapping `<Label>` (`labelId(inputId)`). */
export const Switch = <M>(
	h: Html.H<M>,
	options: Readonly<{
		id: string
		inputId: string
		isChecked: boolean
		onToggle: M
		isDisabled?: boolean | undefined
		className?: string | undefined
	}>,
) =>
	SwitchControl(h, {
		id: options.id,
		inputId: options.inputId,
		isChecked: options.isChecked,
		isDisabled: options.isDisabled,
		labelledBy: labelIdOf(options.inputId),
		className: options.className,
		onToggle: options.onToggle,
	})
