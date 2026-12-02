import { cn } from "@maple/ui/lib/utils"
import { inlineCodeChipStyles, inlineCodePlainStyles, inlineCodeStyles } from "./inline-code.styles"

// The framework-free part of `./inline-code`: what Effect UI code takes from it.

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
