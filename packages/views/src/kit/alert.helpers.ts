import { alertVariants } from "./alert.styles"
import type { VariantProps } from "@maple/ui/lib/variants"

// Framework-free state, ids and helpers the Effect UI kit reads.

export type AlertOptions = VariantProps<typeof alertVariants> & {
	readonly className?: string | undefined
	/** Defaults: crit `"alert"`, warn `"status"`, others none; `null` for no role. */
	readonly role?: string | null | undefined
}
