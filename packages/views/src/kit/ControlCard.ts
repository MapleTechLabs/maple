import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { Array as Arr, Option } from "effect"
import { labelIdOf } from "./choice.helpers"
import { labelStyles } from "./label.styles"
import { Checkbox, type CheckboxOptions } from "./Checkbox"
import { Radio, type RadioGroupConfig } from "./RadioGroup"
// `ControlCard` (Effect UI): the bordered option card of `../ui/control-card`, the whole card the
// control's label. `RadioCard` and `CheckboxCard` draw the control first (with `mt-0.5`); a bare
// `ControlCard` takes the control as its first child.

// `ControlCard`: a bordered option card with a visible kit radio or checkbox, the whole card its
// click target. Unlike `choiceCard`, the control stays drawn (the create-role, add-target and
// source-signal pickers).

export type ControlCardTone = "neutral" | "primary"

const FRAME = "flex cursor-pointer items-start gap-2.5 rounded-md border p-3 font-normal"

const UNCHECKED =
	"hover:border-border-strong active:border-border-strong hover:bg-surface-sunken active:bg-surface-sunken"

const CHECKED = {
	neutral: "border-border-strong bg-surface-strong",
	primary: "border-primary-a4 bg-primary-a1",
} as const satisfies Record<ControlCardTone, string>

/** The card frame's classes: checked in the tone, otherwise the hover surface. */
const controlCardClass = (isChecked: boolean, tone: ControlCardTone): string =>
	cn(FRAME, isChecked ? CHECKED[tone] : UNCHECKED)

export type ControlCardOptions = Readonly<{
	/** The control's input id: the card is its `-label`. */
	inputId: string
	isChecked: boolean
	tone?: ControlCardTone | undefined
}>

export const ControlCard = <M>(h: Html.H<M>, options: ControlCardOptions) =>
	h.label.attrs({
		class: cn(
			labelStyles,
			"has-data-disabled:text-muted-foreground",
			controlCardClass(options.isChecked, options.tone ?? "neutral"),
		),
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
		isChecked: options.checkbox.isChecked,
		tone: options.tone,
	})
		.key(options.checkbox.inputId)
		.children(
			Checkbox(h, { ...options.checkbox, className: cn("mt-0.5", options.checkbox.className) }),
			children,
		)
