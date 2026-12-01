import { cn } from "@maple/ui/lib/utils"
import {
	avatarFallbackStyles,
	avatarFillStyles,
	avatarImageStyles,
	avatarCornerStyles,
	avatarSizeStyles,
	avatarStyles,
} from "./avatar.styles"
import { badgeVariants } from "./badge.styles"
import { kbdGroupStyles, kbdStyles } from "./kbd.styles"
import { separatorStyles } from "./separator.styles"
import type { VariantProps } from "@maple/ui/lib/variants"
import type { Attribute, ChildAttribute, ClickOptions, Html, HtmlBuilder } from "foldkit/html"

type Children = ReadonlyArray<Html | string>

// Small display pieces: keyboard keys, badges, separators and avatars.

/** A keyboard key. */
export const kbd = <Message>(
	h: HtmlBuilder<Message>,
	className: string | undefined,
	children: Children,
): Html => h.kbd([h.Class(cn(kbdStyles, className)), h.DataAttribute("slot", "kbd")], children)

export const kbdGroup = <Message>(
	h: HtmlBuilder<Message>,
	className: string | undefined,
	children: Children,
): Html => h.kbd([h.Class(cn(kbdGroupStyles, className)), h.DataAttribute("slot", "kbd-group")], children)

export type BadgeOptions<Message = never> = VariantProps<typeof badgeVariants> &
	Readonly<{
		className?: string | undefined
		attributes?: ReadonlyArray<Attribute<Message> | ChildAttribute> | undefined
		/** Renders the badge as a button (a removable filter chip). */
		onClick?: Message | undefined
		/** `h.OnClick` options for `onClick`, for a chip inside another click target. */
		clickOptions?: ClickOptions | undefined
		/** Renders the badge as a link (a chip that opens what it names). */
		href?: string | undefined
	}>

/** The badge's classes, for a control that must look like a badge (a picker chip trigger). */
export const badgeClass = (
	options: VariantProps<typeof badgeVariants> & Readonly<{ className?: string | undefined }>,
): string =>
	cn(
		badgeVariants({
			caps: options.caps ?? false,
			className: options.className,
			mono: options.mono ?? false,
			pill: options.pill ?? false,
			size: options.size,
			variant: options.variant,
			weight: options.weight,
		}),
	)

/** `badgeClass` on a span, or a button / link when `onClick` / `href` is set. */
export const badge = <Message>(
	h: HtmlBuilder<Message>,
	options: BadgeOptions<Message>,
	children: Children,
): Html => {
	const attributes = [
		h.Class(badgeClass(options)),
		h.DataAttribute("slot", "badge"),
		...(options.attributes ?? []),
	]
	if (options.href !== undefined) return h.a([...attributes, h.Href(options.href)], children)
	return options.onClick === undefined
		? h.span(attributes, children)
		: h.button(
				[h.Type("button"), ...attributes, h.OnClick(options.onClick, options.clickOptions)],
				children,
			)
}

/** Base UI's Separator: a `role="separator"` div with its orientation attributes. */
export const separator = <Message>(
	h: HtmlBuilder<Message>,
	orientation: "horizontal" | "vertical",
	className: string | undefined,
	slot = "separator",
	styles: string = separatorStyles,
): Html =>
	h.div(
		[
			h.AriaOrientation(orientation),
			h.Class(cn(styles, className)),
			h.DataAttribute("orientation", orientation),
			h.DataAttribute("slot", slot),
			h.Role("separator"),
		],
		[],
	)

/** A `separator` on the quieter `border-subtle` hairline: rules inside a card, between turns or along a rail. */
export const subtleSeparator = <Message>(
	h: HtmlBuilder<Message>,
	orientation: "horizontal" | "vertical",
	className?: string,
): Html => separator(h, orientation, className, "separator", cn(separatorStyles, "bg-border-subtle"))

/**
 * An avatar: the initials, with `imageUrl` (a Clerk avatar, an org
 * logo) laid over them. Until it loads, or if it fails (`alt=""` draws nothing), the initials show;
 * once it loads they hide (`ui/avatar-image.ts`), so transparent logo pixels never show them;
 * assistive tech reads the image, named `imageLabel`, as Base UI leaves it.
 */
export const avatarFallback = <Message>(
	h: HtmlBuilder<Message>,
	options: Readonly<{
		className?: string
		/** `square` for an org, a workspace or the signed-in account tile; `round` (default) for a person. */
		corners?: keyof typeof avatarCornerStyles
		/** The frame's fill: `background` (default), `muted`, or `none` for a logo on its own surface. */
		fill?: keyof typeof avatarFillStyles
		/** The initials' size: `xs` 9px, `sm` 10px, `default` 12px, `lg` 14px. */
		size?: keyof typeof avatarSizeStyles
		fallbackClassName?: string
		imageUrl?: string | undefined
		imageLabel?: string
		imageClassName?: string
		attributes?: ReadonlyArray<Attribute<Message> | ChildAttribute>
	}>,
	/** Initials, or a glyph for an identity without them. */
	initials: string | Html,
): Html => {
	const imageUrl = options.imageUrl ?? ""
	const corners = options.corners ?? "round"
	return h.span(
		[
			h.Class(
				cn(
					avatarStyles,
					avatarCornerStyles[corners].frame,
					avatarFillStyles[options.fill ?? "background"],
					avatarSizeStyles[options.size ?? "default"],
					imageUrl === "" ? undefined : "relative",
					options.className,
				),
			),
			h.DataAttribute("slot", "avatar"),
			...(options.attributes ?? []),
		],
		[
			h.span(
				[
					h.Class(
						cn(
							avatarFallbackStyles,
							avatarCornerStyles[corners].fallback,
							options.fallbackClassName,
						),
					),
					h.DataAttribute("slot", "avatar-fallback"),
					...(imageUrl === "" ? [] : [h.AriaHidden(true)]),
				],
				[initials],
			),
			...(imageUrl === ""
				? []
				: [
						h.img([
							h.Src(imageUrl),
							h.Alt(""),
							...(options.imageLabel === undefined ? [] : [h.AriaLabel(options.imageLabel)]),
							h.Class(cn(avatarImageStyles, "absolute inset-0", options.imageClassName)),
							h.DataAttribute("slot", "avatar-image"),
						]),
					]),
		],
	)
}
