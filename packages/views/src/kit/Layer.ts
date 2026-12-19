import type { Html } from "effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
// `Layer` (Effect UI), as `../ui/layer`: a layer over its positioned parent that lets the pointer
// through (a vignette, a backdrop canvas, a chart overlay). Effect's `Layer` shares the name:
// import this one under another name where both are in scope.

/** The layer's classes, shared with the Effect UI port (`../kit/Layer`). */
const layerClass = (
	options: { readonly clip?: boolean | undefined; readonly className?: string | undefined } = {},
): string =>
	cn("pointer-events-none absolute inset-0", options.clip === true && "overflow-hidden", options.className)

export type LayerOptions = Readonly<{
	/** Cuts what overflows the layer. */
	clip?: boolean | undefined
	className?: string | undefined
}>

export const Layer = <M>(h: Html.H<M>, options: LayerOptions = {}) => h.div.class(layerClass(options))
