import { cn } from "@maple/ui/lib/utils"

// Framework-free state, ids and helpers the Effect UI kit reads.

// `TextLink`: an inline action that reads as a link inside running text or a card footer, with no
// button box. `primary` is a call to action ("View all →"), `muted` a quiet secondary action
// ("Clear filters", "Show 4 more"), `inherit` keeps the surrounding text's colour and only underlines
// (a name in a table cell), `foreground` sets full ink on a link inside quieter text. An `href`
// renders an anchor, an `onClick` a button. A truncating link takes `block truncate` in `className`.

export type TextLinkTone = "primary" | "muted" | "subtle" | "faint" | "foreground" | "error" | "inherit"
export type TextLinkSize = "inherit" | "ui" | "base" | "sm" | "xs" | "2xs" | "3xs" | "caption"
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
	error: "text-severity-error",
	inherit: "",
} as const satisfies Record<TextLinkTone, string>

const SIZE = {
	inherit: "",
	ui: "text-ui",
	base: "text-base",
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
