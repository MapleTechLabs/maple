// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "@effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import {
	emptyContentStyles,
	emptyDescriptionStyles,
	emptyHeaderStyles,
	emptyMediaStackLeftStyles,
	emptyMediaStackRightStyles,
	emptyMediaStyles,
	emptyMediaVariants,
	emptyStyles,
	emptyTitleStyles,
} from "../ui/empty.styles"

// The Empty state (Effect UI): a centred media, title, description and content stack, as
// `../ui/empty`. Each part returns its builder: the caller adds the children.

const part =
	(styles: string, slot: string) =>
	<M>(h: Html.H<M>, className?: string) =>
		h.div.attrs({ class: cn(styles, className), "data-slot": slot })

export const Empty = part(emptyStyles, "empty")
export const EmptyHeader = part(emptyHeaderStyles, "empty-header")
export const EmptyTitle = part(cn(emptyTitleStyles, "font-prose"), "empty-title")
export const EmptyDescription = part(cn(emptyDescriptionStyles, "font-prose"), "empty-description")
export const EmptyContent = part(emptyContentStyles, "empty-content")

/** `EmptyMedia`; the `icon` variant stacks two tilted frames behind the icon tile. The tile is the hole. */
export const EmptyMedia = <M>(
	h: Html.H<M>,
	options: Readonly<{ variant?: "default" | "icon" | undefined; className?: string | undefined }> = {},
) => {
	const variant = options.variant ?? "default"
	const media = cn(emptyMediaVariants({ className: options.className, variant }))
	return h.div.class(media).forward((tile) =>
		h.div
			.attrs({
				class: cn(emptyMediaStyles, options.className),
				"data-slot": "empty-media",
				"data-variant": variant,
			})
			.children(
				variant === "icon" &&
					h.div.attrs({ "aria-hidden": "true", class: cn(media, emptyMediaStackLeftStyles) }),
				variant === "icon" &&
					h.div.attrs({ "aria-hidden": "true", class: cn(media, emptyMediaStackRightStyles) }),
				tile,
			),
	)
}
