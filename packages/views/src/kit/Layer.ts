// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "@effect/ui/html"
import { layerClass } from "../ui/layer"

// `Layer` (Effect UI), as `../ui/layer`: a layer over its positioned parent that lets the pointer
// through (a vignette, a backdrop canvas, a chart overlay). Effect's `Layer` shares the name:
// import this one under another name where both are in scope.

export type LayerOptions = Readonly<{
	/** Cuts what overflows the layer. */
	clip?: boolean | undefined
	className?: string | undefined
}>

export const Layer = <M>(h: Html.H<M>, options: LayerOptions = {}) =>
	h.div.class(
		layerClass({
			...(options.clip === undefined ? {} : { clip: options.clip }),
			...(options.className === undefined ? {} : { className: options.className }),
		}),
	)
