// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "@effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { labelIdOf } from "../ui/choice"
import { type ControlCardTone, controlCardClass } from "../ui/control-card"
import { labelStyles } from "../ui/label.styles"

// `ControlCard` (Effect UI): the bordered option card of `../ui/control-card`, the whole card the
// control's label. The caller puts the radio or checkbox first in the children (with `mt-0.5`),
// then the card's text; chain `.key(...)` in a list.

export type { ControlCardTone } from "../ui/control-card"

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
