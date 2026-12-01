// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "@effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import {
	cardActionStyles,
	cardDescriptionStyles,
	cardFooterStyles,
	cardHeaderStyles,
	cardPanelStyles,
	cardStyles,
	cardTitleStyles,
} from "../ui/card.styles"

// `Card` (Effect UI): a bordered surface with header, title, description, panel, footer and
// action slots, as `../ui/card`. Each part returns its builder for children.

const part =
	(styles: string, slot: string) =>
	<M>(h: Html.H<M>, className?: string) =>
		h.div.attrs({ class: cn(styles, className), "data-slot": slot })

export const Card = part(cardStyles, "card")
export const CardHeader = part(cardHeaderStyles, "card-header")
/** The title: an `h3` in the display face, listed with the page's headings. */
export const CardTitle = <M>(h: Html.H<M>, className?: string) =>
	h.h3.attrs({
		class: cn(cardTitleStyles, "font-display tracking-tight", className),
		"data-slot": "card-title",
	})
export const CardDescription = part(cn(cardDescriptionStyles, "font-prose"), "card-description")
export const CardPanel = part(cardPanelStyles, "card-panel")
export const CardFooter = part(cardFooterStyles, "card-footer")
/** The header's trailing action slot, top-right of the header grid. */
export const CardAction = part(cardActionStyles, "card-action")
