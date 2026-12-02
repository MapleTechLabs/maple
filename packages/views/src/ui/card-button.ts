import type { Attribute, ChildAttribute, Html, HtmlBuilder } from "foldkit/html"
import { cardButtonClass } from "./card-button.helpers"
export { cardButtonClass } from "./card-button.helpers"

export type CardButtonOptions<M> = Readonly<{
	onClick: M
	isSelected?: boolean
	isDisabled?: boolean
	/** `aria-label`, when the card's text alone does not name the action. */
	label?: string
	className?: string
	attributes?: ReadonlyArray<Attribute<M> | ChildAttribute>
}>

export const cardButton = <M>(
	h: HtmlBuilder<M>,
	options: CardButtonOptions<M>,
	children: ReadonlyArray<Html | string>,
): Html =>
	h.button(
		[
			h.Type("button"),
			h.Class(cardButtonClass(options.isSelected, options.className)),
			h.OnClick(options.onClick),
			...(options.isSelected === undefined
				? []
				: [h.AriaPressed(options.isSelected ? "true" : "false")]),
			...((options.isDisabled ?? false) ? [h.Disabled(true)] : []),
			...(options.label === undefined ? [] : [h.AriaLabel(options.label)]),
			...(options.attributes ?? []),
		],
		children,
	)

export type CardLinkOptions<M> = Readonly<{
	href: string
	label?: string
	className?: string
	attributes?: ReadonlyArray<Attribute<M> | ChildAttribute>
}>

/** `CardButton`'s look on a link: a card that navigates instead of acting in place. */
export const cardLink = <M>(
	h: HtmlBuilder<M>,
	options: CardLinkOptions<M>,
	children: ReadonlyArray<Html | string>,
): Html =>
	h.a(
		[
			h.Href(options.href),
			h.Class(cardButtonClass(false, options.className)),
			...(options.label === undefined ? [] : [h.AriaLabel(options.label)]),
			...(options.attributes ?? []),
		],
		children,
	)
