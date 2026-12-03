// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { Array as Arr, Option } from "effect"
import { labelIdOf } from "../ui/choice.helpers"
import { type ControlCardTone, controlCardClass } from "../ui/control-card.helpers"
import { labelStyles } from "../ui/label.styles"
import { Checkbox, type CheckboxOptions } from "./Checkbox"
import { Radio, type RadioGroupConfig } from "./RadioGroup"

// `ControlCard` (Effect UI): the bordered option card of `../ui/control-card`, the whole card the
// control's label. `RadioCard` and `CheckboxCard` draw the control first (with `mt-0.5`); a bare
// `ControlCard` takes the control as its first child.

export type { ControlCardTone } from "../ui/control-card.helpers"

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
