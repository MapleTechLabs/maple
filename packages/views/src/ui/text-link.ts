import { cn } from "@maple/ui/lib/utils"
import type { Attribute, ChildAttribute, ClickOptions, Html, HtmlBuilder } from "foldkit/html"

// `TextLink`: an inline action that reads as a link inside running text or a card footer, with no
// button box. `primary` is a call to action ("View all →"), `muted` a quiet secondary action
// ("Clear filters", "Show 4 more"), `inherit` keeps the surrounding text's colour and only underlines
// (a name in a table cell), `foreground` sets full ink on a link inside quieter text. An `href`
// renders an anchor, an `onClick` a button. A truncating link takes `block truncate` in `className`.

export type TextLinkTone = "primary" | "muted" | "subtle" | "faint" | "foreground" | "inherit"
export type TextLinkSize = "inherit" | "ui" | "sm" | "xs" | "2xs" | "3xs" | "caption"
export type TextLinkWeight = "normal" | "medium"

const BASE =
	"inline-flex cursor-pointer items-center gap-1 underline-offset-2 hover:underline active:underline focus-visible:rounded-xs focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-64"

const TONE = {
	primary: "text-primary",
	muted: "text-muted-foreground hover:text-foreground active:text-foreground",
	/** A hint-row action, one step quieter than `muted`. */
	subtle: "text-foreground-subtle hover:text-foreground-soft active:text-foreground-soft",
	/** An icon-only rail action, quieter still: the faint ink that brightens on hover. */
	faint: "hover:text-foreground active:text-foreground text-foreground-faint",
	foreground: "text-foreground",
	inherit: "",
} as const satisfies Record<TextLinkTone, string>

const SIZE = {
	inherit: "",
	ui: "text-ui",
	sm: "text-sm",
	xs: "text-xs",
	"2xs": "text-2xs",
	"3xs": "text-3xs",
	/** The canvas's caption links: the smallest type on the caption tracking. */
	caption: "text-4xs tracking-caption",
} as const satisfies Record<TextLinkSize, string>

const WEIGHT = { normal: "font-normal", medium: "font-medium" } as const satisfies Record<
	TextLinkWeight,
	string
>

export type TextLinkOptions<M> = Readonly<
	{
		tone?: TextLinkTone
		/** Type size; `inherit` follows the surrounding text, `ui` is the 13px chrome size. */
		size?: TextLinkSize
		/** Defaults to `medium` on `primary`, otherwise the surrounding weight. */
		weight?: TextLinkWeight
		/** Monospace, for links that sit among IDs and attribute values. */
		isMono?: boolean
		className?: string
		attributes?: ReadonlyArray<Attribute<M> | ChildAttribute>
	} & (
		| { href: string; onClick?: never; isDisabled?: never }
		| {
				onClick: M
				isDisabled?: boolean
				/** `h.OnClick` options, for a link inside another click target (stop, prevent). */
				clickOptions?: ClickOptions
				href?: never
		  }
	)
>

export const textLinkClass = (
	tone: TextLinkTone = "primary",
	isMono = false,
	className?: string,
	look: Readonly<{ size?: TextLinkSize | undefined; weight?: TextLinkWeight | undefined }> = {},
): string => {
	const weight = look.weight ?? (tone === "primary" ? "medium" : undefined)
	return cn(
		BASE,
		TONE[tone],
		SIZE[look.size ?? "inherit"],
		weight === undefined ? "" : WEIGHT[weight],
		isMono && "font-mono",
		className,
	)
}

export const textLink = <M>(
	h: HtmlBuilder<M>,
	options: TextLinkOptions<M>,
	children: ReadonlyArray<Html | string>,
): Html => {
	const className = h.Class(
		textLinkClass(options.tone, options.isMono, options.className, {
			size: options.size,
			weight: options.weight,
		}),
	)
	const extra = options.attributes ?? []
	if (options.href !== undefined) return h.a([className, h.Href(options.href), ...extra], children)
	return h.button(
		[
			h.Type("button"),
			className,
			h.OnClick(options.onClick, options.clickOptions),
			...((options.isDisabled ?? false) ? [h.Disabled(true)] : []),
			...extra,
		],
		children,
	)
}
