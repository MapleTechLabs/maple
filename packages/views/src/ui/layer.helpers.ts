import { cn } from "@maple/ui/lib/utils"

// The framework-free part of `./layer`: what Effect UI code takes from it.

/** The layer's classes, shared with the Effect UI port (`../kit/Layer`). */
export const layerClass = (
	options: { readonly clip?: boolean | undefined; readonly className?: string | undefined } = {},
): string =>
	cn("pointer-events-none absolute inset-0", options.clip === true && "overflow-hidden", options.className)
