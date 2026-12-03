// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { Array as Arr } from "effect"
import { CROSSFADE_VARIANT, type CrossfadeOptions } from "../ui/crossfade.helpers"

// `Crossfade` (Effect UI): a few states stacked in one grid cell, the shown one faded in and the rest
// out, as `../ui/crossfade` draws it. Every layer stays mounted; hidden ones are aria-hidden.

export type { CrossfadeOptions } from "../ui/crossfade.helpers"

export type CrossfadeLayer<M> = Readonly<{
	isShown: boolean
	children: ReadonlyArray<View.Content<M> | string>
	/** Added while hidden, such as `-translate-y-1.5` for a layer that leaves upward. */
	hiddenClassName?: string | undefined
	className?: string | undefined
}>

export const Crossfade = <M>(
	h: Html.H<M>,
	options: CrossfadeOptions,
	layers: ReadonlyArray<CrossfadeLayer<M>>,
) => {
	const variant = CROSSFADE_VARIANT[options.variant]
	const element = options.as === "div" ? h.div : h.span
	return element.class(cn("grid place-items-center", options.className)).children(
		Arr.map(layers, (layer) =>
			element
				.attrs({
					class: cn(
						"col-start-1 row-start-1 motion-reduce:transition-opacity",
						variant.layer,
						layer.className,
						!layer.isShown && cn("pointer-events-none", variant.hidden, layer.hiddenClassName),
					),
					"aria-hidden": layer.isShown ? "false" : "true",
				})
				.children(layer.children),
		),
	)
}
