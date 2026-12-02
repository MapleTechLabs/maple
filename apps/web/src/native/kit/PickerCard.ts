// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { CardButton, CardLink } from "@maple/views/kit/CardButton"
import { RevealIcon } from "@maple/views/kit/RevealIcon"
import { VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"

// A provider in a picker grid (Effect UI), as `page/kit/picker-card`: its tile, name and what it
// brings in, as one card that acts in place or navigates.

export type PickerCardOptions<M> = Readonly<{
	/** Keys the card among its siblings, so a search that filters the grid keeps each card's node. */
	key: string
	leading: View.Content<M>
	title: string
	description: string
	/** `2`: the description wraps to a second line before it truncates, for a card in a narrow grid. */
	descriptionLines?: 1 | 2
	/** Beside the name, before the chevron: a "Connected" or "Added" badge. */
	trailing?: View.Content<M> | null
	action: Readonly<{ onClick: M; isDisabled?: boolean }> | Readonly<{ href: string }>
}>

/** A provider card for a picker grid: tile, name, one muted line, and a chevron on hover. */
export const PickerCard = <M>(h: Html.H<M>, options: PickerCardOptions<M>) => {
	const isDisabled = "onClick" in options.action && options.action.isDisabled === true
	const children = [
		options.leading,
		VStack(h, { gap: "0.5", shrink: true, grow: true, as: "span" }).children(
			Typography(h, { size: "sm", weight: "medium", truncate: true }).children(options.title),
			options.descriptionLines === 2
				? Typography(h, { size: "xs", tone: "muted", className: "line-clamp-2 font-prose" }).children(
						options.description,
					)
				: Typography(h, {
						size: "xs",
						tone: "muted",
						truncate: true,
						className: "font-prose",
					}).children(options.description),
		),
		options.trailing ?? null,
		isDisabled ? null : RevealIcon(h, "ChevronRightIcon"),
	]
	const className = "flex items-center gap-3 px-3 py-3"
	return "href" in options.action
		? CardLink(h, { href: options.action.href, className }).key(options.key).children(children)
		: CardButton(h, { className, isDisabled })
				.key(options.key)
				.on("click", options.action.onClick)
				.children(children)
}
