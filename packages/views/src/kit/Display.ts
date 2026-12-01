// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import {
	avatarCornerStyles,
	avatarFallbackStyles,
	avatarFillStyles,
	avatarImageStyles,
	avatarSizeStyles,
	avatarStyles,
} from "../ui/avatar.styles"
import { badgeClass, type BadgeOptions as FoldkitBadgeOptions } from "../ui/display"
import { kbdGroupStyles, kbdStyles } from "../ui/kbd.styles"
import { separatorStyles } from "../ui/separator.styles"

// Small display pieces (Effect UI): keyboard keys, badges, separators and avatars, as `../ui/display`.
// Each returns its root builder: the caller adds attributes, handlers and children.

export { badgeClass } from "../ui/display"

/** A keyboard key. */
export const Kbd = <M>(h: Html.H<M>, className?: string) =>
	h.kbd.attrs({ class: cn(kbdStyles, className), "data-slot": "kbd" })

export const KbdGroup = <M>(h: Html.H<M>, className?: string) =>
	h.kbd.attrs({ class: cn(kbdGroupStyles, className), "data-slot": "kbd-group" })

export type BadgeOptions = Omit<FoldkitBadgeOptions, "attributes" | "onClick" | "clickOptions" | "href">

/** `badgeClass` on a span. */
export const Badge = <M>(h: Html.H<M>, options: BadgeOptions = {}) =>
	h.span.attrs({ class: badgeClass(options), "data-slot": "badge" })

/** The badge as a button (a removable filter chip): chain `.on("click", message)`. */
export const BadgeButton = <M>(h: Html.H<M>, options: BadgeOptions = {}) =>
	h.button.attrs({ type: "button", class: badgeClass(options), "data-slot": "badge" })

/** The badge as a link (a chip that opens what it names). */
export const BadgeLink = <M>(h: Html.H<M>, options: BadgeOptions & Readonly<{ href: string }>) =>
	h.a.attrs({ class: badgeClass(options), "data-slot": "badge", href: options.href })

/** Base UI's Separator: a `role="separator"` div with its orientation attributes. */
export const Separator = <M>(
	h: Html.H<M>,
	orientation: "horizontal" | "vertical",
	className?: string,
	slot = "separator",
	styles: string = separatorStyles,
) =>
	h.div.attrs({
		"aria-orientation": orientation,
		class: cn(styles, className),
		"data-orientation": orientation,
		"data-slot": slot,
		role: "separator",
	})

/** A `Separator` on the quieter `border-subtle` hairline. */
export const SubtleSeparator = <M>(
	h: Html.H<M>,
	orientation: "horizontal" | "vertical",
	className?: string,
) => Separator(h, orientation, className, "separator", cn(separatorStyles, "bg-border-subtle"))

export type AvatarFallbackOptions = Readonly<{
	className?: string | undefined
	/** `square` for an org, a workspace or the signed-in account tile; `round` (default) for a person. */
	corners?: keyof typeof avatarCornerStyles | undefined
	/** The frame's fill: `background` (default), `muted`, or `none` for a logo on its own surface. */
	fill?: keyof typeof avatarFillStyles | undefined
	/** The initials' size: `xs` 9px, `sm` 10px, `default` 12px, `lg` 14px. */
	size?: keyof typeof avatarSizeStyles | undefined
	fallbackClassName?: string | undefined
	imageUrl?: string | undefined
	imageLabel?: string | undefined
	imageClassName?: string | undefined
}>

/** An avatar: the initials, with `imageUrl` laid over them, as `../ui/display`'s `avatarFallback`. */
export const AvatarFallback = <M>(
	h: Html.H<M>,
	options: AvatarFallbackOptions,
	/** Initials, or a glyph for an identity without them. */
	initials: string | View.Content<M>,
) => {
	const imageUrl = options.imageUrl ?? ""
	const corners = options.corners ?? "round"
	return h.span
		.attrs({
			class: cn(
				avatarStyles,
				avatarCornerStyles[corners].frame,
				avatarFillStyles[options.fill ?? "background"],
				avatarSizeStyles[options.size ?? "default"],
				imageUrl === "" ? undefined : "relative",
				options.className,
			),
			"data-slot": "avatar",
		})
		.children(
			h.span
				.attrs({
					class: cn(
						avatarFallbackStyles,
						avatarCornerStyles[corners].fallback,
						options.fallbackClassName,
					),
					"data-slot": "avatar-fallback",
					"aria-hidden": imageUrl === "" ? undefined : "true",
				})
				.children(initials),
			imageUrl !== "" &&
				h.img.attrs({
					src: imageUrl,
					alt: "",
					"aria-label": options.imageLabel,
					class: cn(avatarImageStyles, "absolute inset-0", options.imageClassName),
					"data-slot": "avatar-image",
				}),
		)
}
