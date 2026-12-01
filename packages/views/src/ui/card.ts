import { cn } from "@maple/ui/lib/utils"
import {
	cardActionStyles,
	cardDescriptionStyles,
	cardFooterStyles,
	cardHeaderStyles,
	cardPanelStyles,
	cardStyles,
	cardTitleStyles,
} from "./card.styles"
import type { Attribute, Html, HtmlBuilder } from "foldkit/html"

// `Card`: a bordered surface with header, title, description, panel, footer and action slots.

type Children = ReadonlyArray<Html | string>

const part =
	(styles: string, slot: string) =>
	<M>(
		h: HtmlBuilder<M>,
		children: Children,
		className?: string,
		attributes: ReadonlyArray<Attribute<M>> = [],
	): Html =>
		h.div([h.Class(cn(styles, className)), h.DataAttribute("slot", slot), ...attributes], children)

export const card = part(cardStyles, "card")
export const cardHeader = part(cardHeaderStyles, "card-header")
// A card's title and description are prose, in the same sans faces as dialog and alert copy. The
// title is an `h3` on the `heading` card size, so assistive tech lists it with the page's headings.
export const cardTitle = <M>(
	h: HtmlBuilder<M>,
	children: Children,
	className?: string,
	attributes: ReadonlyArray<Attribute<M>> = [],
): Html =>
	h.h3(
		[
			h.Class(cn(cardTitleStyles, "font-display tracking-tight", className)),
			h.DataAttribute("slot", "card-title"),
			...attributes,
		],
		children,
	)
export const cardDescription = part(cn(cardDescriptionStyles, "font-prose"), "card-description")
export const cardPanel = part(cardPanelStyles, "card-panel")
export const cardFooter = part(cardFooterStyles, "card-footer")
/** The header's trailing action slot (a menu, a button), top-right of the header grid. */
export const cardAction = part(cardActionStyles, "card-action")
