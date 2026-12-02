import { cn } from "@maple/ui/lib/utils"
import { Array as Arr } from "effect"
import type { Html, HtmlBuilder } from "foldkit/html"
import { type CrossfadeOptions, CROSSFADE_VARIANT } from "./crossfade.helpers"
export { type CrossfadeOptions, CROSSFADE_VARIANT } from "./crossfade.helpers"

export type CrossfadeLayer = Readonly<{
	isShown: boolean
	children: ReadonlyArray<Html | string>
	/** Added while hidden, such as `-translate-y-1.5` for a layer that leaves upward. */
	hiddenClassName?: string
	className?: string
}>

export const crossfade = <M>(
	h: HtmlBuilder<M>,
	options: CrossfadeOptions,
	layers: ReadonlyArray<CrossfadeLayer>,
): Html => {
	const variant = CROSSFADE_VARIANT[options.variant]
	const element = options.as === "div" ? h.div : h.span
	return element(
		[h.Class(cn("grid place-items-center", options.className))],
		Arr.map(layers, (layer) =>
			element(
				[
					h.Class(
						cn(
							"col-start-1 row-start-1 motion-reduce:transition-opacity",
							variant.layer,
							layer.className,
							!layer.isShown &&
								cn("pointer-events-none", variant.hidden, layer.hiddenClassName),
						),
					),
					h.AriaHidden(!layer.isShown),
				],
				layer.children,
			),
		),
	)
}
