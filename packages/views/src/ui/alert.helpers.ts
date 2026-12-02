import { alertVariants } from "./alert.styles"
import type { VariantProps } from "@maple/ui/lib/variants"

// The framework-free part of `./alert`: what Effect UI code takes from it.

export type AlertOptions = VariantProps<typeof alertVariants> & {
	readonly className?: string | undefined
	/** Defaults: crit `"alert"`, warn `"status"`, others none; `null` for no role. */
	readonly role?: string | null | undefined
}
