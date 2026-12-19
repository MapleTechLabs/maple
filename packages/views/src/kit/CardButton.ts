import type { Html } from "effect/ui/html"
import { Option } from "effect"
import { cn } from "@maple/ui/lib/utils"
// `CardButton` (Effect UI): a whole card as one click target, as `../ui/card-button`; chain
// `.on("click", message)`. `CardLink` is its look on a link. `className` owns the layout.

// `CardButton`: a whole card as one click target (template tiles, source and destination pickers,
// metric cards). The card owns surface, border, hover, selection and focus; the caller's
// `className` owns layout (direction, gap, padding).

const BASE =
	"group rounded-md border bg-card text-left hover:border-border-strong active:border-border-strong hover:bg-surface-sunken active:bg-surface-sunken outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background disabled:cursor-not-allowed disabled:opacity-64 disabled:hover:border-border disabled:active:border-border disabled:hover:bg-card disabled:active:bg-card"

const SELECTED =
	"border-primary-a4 bg-primary-a1 hover:border-primary-a4 active:border-primary-a4 hover:bg-primary-a2 active:bg-primary-a2"

export const cardButtonClass = (isSelected = false, className?: string): string =>
	cn(BASE, isSelected && SELECTED, className)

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
