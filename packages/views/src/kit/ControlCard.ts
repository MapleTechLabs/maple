import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { Array as Arr, Option } from "effect"
import { labelIdOf } from "./choice.helpers"
import { labelStyles } from "./label.styles"
import { SwitchControl, type SwitchOptions } from "./Switch"
import { Checkbox, type CheckboxOptions } from "./Checkbox"
import { Radio, type RadioGroupConfig } from "./RadioGroup"

// Each card wraps its control in a label so the entire surface is clickable.
// Checkboxes and radios lead the label. Switches follow the setting description.

export type ControlCardTone = "neutral" | "primary"

const FRAME = "flex items-start gap-2.5 rounded-md border p-3 font-normal"

const UNCHECKED =
	"hover:border-border-strong active:border-border-strong hover:bg-surface-sunken active:bg-surface-sunken"

const CHECKED = {
	neutral: "border-border-strong bg-surface-strong",
	primary: "border-primary-a4 bg-primary-a1",
} as const satisfies Record<ControlCardTone, string>

/** The card frame's classes: checked in the tone, otherwise the hover surface. */
const controlCardClass = (options: ControlCardOptions): string =>
	cn(
		FRAME,
		options.isDisabled ? "cursor-not-allowed text-muted-foreground" : "cursor-pointer",
		options.isChecked ? CHECKED[options.tone ?? "neutral"] : !options.isDisabled && UNCHECKED,
		options.className,
	)

export type ControlCardOptions = Readonly<{
	/** The control's input id: the card is its `-label`. */
	inputId: string
	isChecked: boolean
	isDisabled?: boolean | undefined
	className?: string | undefined
	tone?: ControlCardTone | undefined
}>

export const ControlCard = <M>(h: Html.H<M>, options: ControlCardOptions) =>
	h.label.attrs({
		class: cn(labelStyles, "has-data-disabled:text-muted-foreground", controlCardClass(options)),
		"data-slot": "label",
		id: labelIdOf(options.inputId),
	})

/** One radio of a `RadioGroup` as a card: `value`'s radio, then `children`. Nothing for an unknown value. */
export const RadioCard = <M, const C extends View.Children<M>>(
	h: Html.H<M>,
	options: Readonly<{ config: RadioGroupConfig<M>; value: string; tone?: ControlCardTone | undefined }>,
	children: C,
) =>
	Option.match(
		Arr.findFirst(options.config.items, (item) => item.value === options.value),
		{
			onNone: () => [],
			onSome: (item) => [
				ControlCard(h, {
					inputId: item.inputId,
					isDisabled: item.isDisabled,
					isChecked: Option.contains(options.config.value, item.value),
					tone: options.tone,
				})
					.key(item.value)
					.children(Radio(h, options.config, item.value, "mt-0.5"), children),
			],
		},
	)

/** A checkbox as a card: the checkbox, then `children`. */
export const CheckboxCard = <M, const C extends View.Children<M>>(
	h: Html.H<M>,
	options: Readonly<{ checkbox: CheckboxOptions<M>; tone?: ControlCardTone | undefined }>,
	children: C,
) =>
	ControlCard(h, {
		inputId: options.checkbox.inputId,
		isDisabled: options.checkbox.isDisabled,
		isChecked: options.checkbox.isChecked,
		tone: options.tone,
	})
		.key(options.checkbox.inputId)
		.children(
			Checkbox(h, { ...options.checkbox, className: cn("mt-0.5", options.checkbox.className) }),
			children,
		)

/** A setting with a trailing switch. The whole row toggles, while only its title names the switch. */
export const SwitchCard = <M>(
	h: Html.H<M>,
	options: Readonly<{
		control: SwitchOptions<M>
		title: string
		description?: string | undefined
		tone?: ControlCardTone | undefined
	}>,
) => {
	const { control, title, description } = options
	const titleId = `${control.inputId}-title`
	const descriptionId = description === undefined ? undefined : `${control.inputId}-description`
	return ControlCard(h, {
		inputId: control.inputId,
		isChecked: control.isChecked,
		isDisabled: control.isDisabled,
		tone: options.tone,
		className: "items-center justify-between gap-4",
	}).children(
		h.span
			.class("grid min-w-0 gap-1 wrap-anywhere")
			.children(
				h.span.id(titleId).class("font-medium leading-snug").children(title),
				description !== undefined &&
					h.span
						.attrs({ id: descriptionId, class: "text-xs leading-relaxed text-muted-foreground" })
						.children(description),
			),
		SwitchControl(h, { ...control, labelledBy: titleId, describedBy: descriptionId }),
	)
}
