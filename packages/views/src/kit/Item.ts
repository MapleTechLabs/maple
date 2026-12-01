// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import type { VariantProps } from "@maple/ui/lib/variants"
import {
	itemActionsStyles,
	itemContentStyles,
	itemDescriptionStyles,
	itemGroupStyles,
	itemMediaVariants,
	itemTitleStyles,
	itemVariants,
} from "../ui/item.styles"

// The Item row (Effect UI): media, title, description, actions and its group, as `../ui/item`.
// Each part returns its builder for children.

type ItemVariant = NonNullable<VariantProps<typeof itemVariants>["variant"]>
type ItemSize = NonNullable<VariantProps<typeof itemVariants>["size"]>

export const ItemGroup = <M>(h: Html.H<M>, className?: string) =>
	h.div.attrs({ role: "list", "data-slot": "item-group", class: cn(itemGroupStyles, className) })

export type ItemOptions = Readonly<{
	variant?: ItemVariant | undefined
	size?: ItemSize | undefined
	className?: string | undefined
	/** `render={<li />}`. */
	tag?: "div" | "li" | undefined
}>

/** `Item`; Base UI's `useRender` state writes `data-slot`, `data-variant` and `data-size`. */
export const Item = <M>(h: Html.H<M>, options: ItemOptions = {}) => {
	const variant = options.variant ?? "default"
	const size = options.size ?? "default"
	return (options.tag === "li" ? h.li : h.div).attrs({
		class: cn(itemVariants({ variant, size, className: options.className })),
		"data-slot": "item",
		"data-variant": variant,
		"data-size": size,
	})
}

export const ItemMedia = <M>(
	h: Html.H<M>,
	options: Readonly<{
		variant?: "default" | "icon" | "image" | undefined
		className?: string | undefined
	}> = {},
) => {
	const variant = options.variant ?? "default"
	return h.div.attrs({
		"data-slot": "item-media",
		"data-variant": variant,
		class: cn(itemMediaVariants({ variant, className: options.className })),
	})
}

const part =
	(styles: string, slot: string) =>
	<M>(h: Html.H<M>, className?: string) =>
		h.div.attrs({ "data-slot": slot, class: cn(styles, className) })

export const ItemContent = part(itemContentStyles, "item-content")
export const ItemTitle = part(itemTitleStyles, "item-title")
export const ItemActions = part(itemActionsStyles, "item-actions")

/** `title`: the native tooltip a truncated description carries. */
export const ItemDescription = <M>(h: Html.H<M>, className?: string, title?: string) =>
	h.p.attrs({ "data-slot": "item-description", class: cn(itemDescriptionStyles, className), title })

/** A raised `Item` card whose media (a brand plate) sits top-aligned beside multi-line content. */
export const MediaCard = <M>(h: Html.H<M>, media: View.Content<M>) =>
	Item(h, { variant: "card", className: "items-start gap-4 p-4" }).children(ItemMedia(h).children(media))
