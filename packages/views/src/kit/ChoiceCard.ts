// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { CHECKED, FRAME, UNCHECKED } from "../ui/choice-card.helpers"

// `ChoiceCard` (Effect UI): a whole card that picks an option, over a visually hidden native radio
// or checkbox, as `../ui/choice-card`. The card owns frame, hover, checked tint and focus ring;
// `className` owns its layout (direction, gap, padding).

export { choiceCheckClass } from "../ui/choice-card.helpers"

export type ChoiceCardOptions<M> = Readonly<{
	type: "radio" | "checkbox"
	/** The radio group's `name`. */
	name?: string | undefined
	isChecked: boolean
	isDisabled?: boolean | undefined
	/** The hidden input's `aria-label`. */
	label: string
	onChange: M
	className?: string | undefined
}>

/** The `label` comes back. */
export const ChoiceCard = <M, const C extends View.Children<M>>(
	h: Html.H<M>,
	options: ChoiceCardOptions<M>,
	children: C,
) =>
	h.label
		.class(cn("group relative", options.isDisabled === true ? "cursor-not-allowed" : "cursor-pointer"))
		.children(
			h.input
				.attrs({
					type: options.type,
					name: options.name,
					class: "peer sr-only",
					"aria-label": options.label,
				})
				.checked(options.isChecked)
				.disabled(options.isDisabled === true)
				.on("change", options.onChange),
			h.div
				.class(cn(FRAME, options.className, options.isChecked ? CHECKED : UNCHECKED))
				.children(children),
		)
