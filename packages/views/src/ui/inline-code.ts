import { cn } from "@maple/ui/lib/utils"
import { inlineCodeChipStyles, inlineCodePlainStyles, inlineCodeStyles } from "./inline-code.styles"
import type { Html, HtmlBuilder } from "foldkit/html"

// `InlineCode`: inline monospace for identifiers and commands inside prose, as a chip or plain.

export const inlineCodeClassName = (variant: "chip" | "plain", className?: string): string =>
	cn(inlineCodeStyles, variant === "chip" ? inlineCodeChipStyles : inlineCodePlainStyles, className)

export const INLINE_CODE_SIZE = {
	inherit: "",
	"3xs": "text-3xs",
	"2xs": "text-2xs",
	xs: "text-xs/5",
} as const
export const INLINE_CODE_TONE = {
	inherit: "",
	foreground: "text-foreground",
	muted: "text-muted-foreground",
	primary: "text-primary",
	/** The surrounding text's colour, for code inside a toned sentence. */
	parent: "text-inherit",
} as const

/** `InlineCode`: inline monospace for identifiers and commands inside prose. */
export const inlineCode = <Message>(
	h: HtmlBuilder<Message>,
	options: {
		readonly variant?: "chip" | "plain" | undefined
		/** `2xs` for ids in dense detail grids; otherwise it follows the surrounding text. */
		readonly size?: keyof typeof INLINE_CODE_SIZE | undefined
		readonly tone?: keyof typeof INLINE_CODE_TONE | undefined
		readonly className?: string | undefined
	},
	children: ReadonlyArray<Html | string>,
): Html =>
	h.code(
		[
			h.Class(
				inlineCodeClassName(
					options.variant ?? "chip",
					cn(
						INLINE_CODE_SIZE[options.size ?? "inherit"],
						INLINE_CODE_TONE[options.tone ?? "inherit"],
						options.className,
					),
				),
			),
			h.DataAttribute("slot", "inline-code"),
		],
		children,
	)
