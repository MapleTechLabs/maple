// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "effect/ui/html"
import { TONE_FILL, type Tone } from "@maple/ui/lib/tone"
import { cn } from "@maple/ui/lib/utils"
import { Number as Num, Array as Arr } from "effect"
import { styleText } from "./style-text"

// `ToneBars` (Effect UI): a row of bars scaled to the tallest, each in its own tone.

export type ToneBar = Readonly<{ key: string; value: number; tone: Tone; title: string }>

/** Only a zero-height bar disappears; the shortest still shows as a sliver. */
const MIN_HEIGHT_PERCENT = 12

/** The bars, each titled with its value; the row is one `img` named by `label`. */
export const ToneBars = <M>(
	h: Html.H<M>,
	options: Readonly<{ bars: ReadonlyArray<ToneBar>; label: string; className?: string | undefined }>,
) => {
	const max = Num.ReducerMax.combineAll([0, ...Arr.map(options.bars, (bar) => bar.value)])
	return h.div
		.attrs({
			role: "img",
			"aria-label": options.label,
			class: cn("flex h-8 items-end gap-0.5", options.className),
		})
		.children(
			Arr.map(options.bars, (bar) =>
				h.div.key(bar.key).attrs({
					title: bar.title,
					class: cn("min-w-0 flex-1 rounded-2xs", TONE_FILL[bar.tone]),
					style: styleText({
						height: `${Num.ReducerMax.combine(max > 0 ? Num.multiply(Num.divideUnsafe(bar.value, max), 100) : 0, MIN_HEIGHT_PERCENT)}%`,
					}),
				}),
			),
		)
}
