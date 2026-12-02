import { cn } from "@maple/ui/lib/utils"
import type { Html, HtmlBuilder } from "foldkit/html"
import { UNCHECKED, FRAME, CHECKED } from "./choice-card.helpers"
export { choiceCheckClass, UNCHECKED, FRAME, CHECKED } from "./choice-card.helpers"

export type ChoiceCardOptions<M> = Readonly<{
	type: "radio" | "checkbox"
	/** The radio group's `name`. */
	name?: string | undefined
	isChecked: boolean
	isDisabled?: boolean | undefined
	/** The hidden input's `aria-label`. */
	label: string
	onChange: M
	className?: string
}>

export const choiceCard = <M>(
	h: HtmlBuilder<M>,
	options: ChoiceCardOptions<M>,
	children: ReadonlyArray<Html | string>,
): Html =>
	h.label(
		[
			h.Class(
				cn("group relative", options.isDisabled === true ? "cursor-not-allowed" : "cursor-pointer"),
			),
		],
		[
			h.input([
				h.Type(options.type),
				...(options.name === undefined ? [] : [h.Name(options.name)]),
				h.Class("peer sr-only"),
				h.Checked(options.isChecked),
				...(options.isDisabled === true ? [h.Disabled(true)] : []),
				h.AriaLabel(options.label),
				h.OnChange(() => options.onChange),
			]),
			h.div([h.Class(cn(FRAME, options.className, options.isChecked ? CHECKED : UNCHECKED))], children),
		],
	)
