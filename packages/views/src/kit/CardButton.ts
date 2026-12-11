// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "effect/ui/html"
import { cardButtonClass } from "./card-button.helpers"
import { Option } from "effect"

// `CardButton` (Effect UI): a whole card as one click target, as `../ui/card-button`; chain
// `.on("click", message)`. `CardLink` is its look on a link. `className` owns the layout.

export { cardButtonClass } from "./card-button.helpers"

export type CardButtonOptions = Readonly<{
	isSelected?: boolean | undefined
	isDisabled?: boolean | undefined
	/** `aria-label`, when the card's text alone does not name the action. */
	label?: string | undefined
	className?: string | undefined
}>

export const CardButton = <M>(h: Html.H<M>, options: CardButtonOptions = {}) =>
	h.button
		.attrs({
			type: "button",
			class: cardButtonClass(options.isSelected, options.className),
			"aria-pressed": Option.getOrUndefined(
				Option.map(Option.fromUndefinedOr(options.isSelected), (isSelected) =>
					isSelected ? "true" : "false",
				),
			),
			"aria-label": options.label,
		})
		.disabled(options.isDisabled ?? false)

export const CardLink = <M>(
	h: Html.H<M>,
	options: Readonly<{ href: string; label?: string | undefined; className?: string | undefined }>,
) =>
	h.a.attrs({
		href: options.href,
		class: cardButtonClass(false, options.className),
		"aria-label": options.label,
	})
