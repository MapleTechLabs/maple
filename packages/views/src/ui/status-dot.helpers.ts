import { statusDotVariants } from "./status-dot.styles"
import type { VariantProps } from "@maple/ui/lib/variants"

// The framework-free part of `./status-dot`: what Effect UI code takes from it.

// `StatusDot`: a small static status dot in one of the kit's tones, decorative beside a label.

export type StatusDotBaseOptions = VariantProps<typeof statusDotVariants> &
	Readonly<{
		className?: string | undefined
	}>
