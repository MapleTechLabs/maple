import { cn } from "@maple/ui/lib/utils"

// Framework-free state, ids and helpers the Effect UI kit reads.

/** The layer's classes, shared with the Effect UI port (`../kit/Layer`). */
export const layerClass = (
	options: { readonly clip?: boolean | undefined; readonly className?: string | undefined } = {},
): string =>
	cn("pointer-events-none absolute inset-0", options.clip === true && "overflow-hidden", options.className)
