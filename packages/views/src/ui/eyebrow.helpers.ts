import { eyebrowSizeStyles, eyebrowToneStyles, eyebrowVariants } from "./eyebrow.styles"
import type { VariantProps } from "@maple/ui/lib/variants"
import { type IconName } from "./icon.helpers"

// The framework-free part of `./eyebrow`: what Effect UI code takes from it.

export { eyebrowVariants } from "./eyebrow.styles"

export interface EyebrowBaseOptions {
	readonly variant?: VariantProps<typeof eyebrowVariants>["variant"]
	/** The ink, when the label carries a state; the variant's grey otherwise. */
	readonly tone?: keyof typeof eyebrowToneStyles
	readonly size?: keyof typeof eyebrowSizeStyles
	readonly as?: "span" | "div" | "p" | "ul" | "h2" | "h3" | "h4" | "h5"
	readonly className?: string | undefined
	/** `tight`: a label beside a glyph that may wrap to two lines; `3.5` and `4` sit it on a row's line. */
	readonly leading?: "tight" | "3.5" | "4" | undefined
	/** `overline`: the wide tracking of a column heading. */
	readonly tracking?: "overline" | undefined
	/** A glyph before the label, for a group whose kind reads faster as a picture. */
	readonly icon?: IconName
}

// A trailing "(hint)" often holds units or syntax (`5m`, `AND`); the mono variant's uppercasing would change its meaning.
export const EYEBROW_HINT = /^(.*\S)(\s+\(.*\))$/
