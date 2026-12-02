import { statusDotVariants } from "./status-dot.styles"
import type { VariantProps } from "@maple/ui/lib/variants"

// Framework-free state, ids and helpers the Effect UI kit reads.

// `StatusDot`: a small static status dot in one of the kit's tones, decorative beside a label.

export type StatusDotBaseOptions = VariantProps<typeof statusDotVariants> &
	Readonly<{
		className?: string | undefined
	}>
