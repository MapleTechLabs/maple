import { cn } from "@maple/ui/lib/utils"
import type { Html, HtmlBuilder } from "foldkit/html"
import { badge } from "@maple/views/ui/display"
import { Array as Arr } from "effect"

/** The "+N" after a first name: a chip with a hover state, naming the hidden rest on hover. */
export const moreChip = <M>(
	h: HtmlBuilder<M>,
	options: Readonly<{ count: number; names?: ReadonlyArray<string>; className?: string }>,
): Html =>
	badge(
		h,
		{
			variant: "muted",
			size: "dense",
			mono: true,
			weight: "normal",
			className: cn("cursor-default", options.className),
			attributes:
				options.names === undefined || options.names.length === 0
					? []
					: [h.Title(Arr.join(options.names, ", "))],
		},
		[`+${options.count}`],
	)
