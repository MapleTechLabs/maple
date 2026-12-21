import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { Array as Arr } from "effect"
// `Crossfade` (Effect UI): a few states stacked in one grid cell, the shown one faded in and the rest
// out, as `../ui/crossfade` draws it. Every layer stays mounted; hidden ones are aria-hidden.

/**
 * `crossfade`: a few states stacked in one grid cell, the shown one faded in and the rest out, so
 * a swap never blinks or shifts the layout. Every layer stays mounted; hidden ones are aria-hidden.
 */

const CROSSFADE_VARIANT = {
	/** A glyph: the hidden one shrinks back a little (spinner into a check). */
	glyph: {
		layer: "transition-[opacity,scale] duration-240 ease-out motion-reduce:transition-opacity",
		hidden: "motion-safe:scale-[0.92] opacity-0",
	},
	/** Text: the hidden one blurs out; a layer's `hiddenClassName` picks the way it leaves. */
	text: {
		layer: "transition-[opacity,translate,filter] duration-300 ease-out motion-reduce:transition-opacity",
		hidden: "opacity-0 motion-safe:blur-xs",
	},
} as const

export type CrossfadeOptions = Readonly<{
	variant: keyof typeof CROSSFADE_VARIANT
	as?: "span" | "div"
	className?: string
}>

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
						"col-start-1 row-start-1",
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
