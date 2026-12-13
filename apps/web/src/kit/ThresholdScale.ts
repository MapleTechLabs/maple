// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * `ThresholdScale` (Effect UI), as `page/kit/threshold-scale`: a good / needs-work / poor track split
 * at two thresholds, with a marker at the reading (a Web Vital's p75 against web.dev's thresholds).
 */
import * as Num from "effect/Number"
import type { Html } from "effect/ui/html"
import { TONE_FILL } from "@maple/ui/lib/tone"
import { cn } from "@maple/ui/lib/utils"
import { SegmentedBar } from "@maple/views/kit/Meter"
import { styleText } from "@maple/views/kit/style-text"

// How far past the poor threshold the track runs, so a poor reading still has room to sit in.
const OVERSHOOT = 1.5

export type ThresholdScaleOptions = Readonly<{
	value: number
	good: number
	poor: number
	label: string
	className?: string | undefined
}>

/** A good / needs-work / poor track split at two thresholds, with a marker at the reading. */
export const ThresholdScale = <M>(h: Html.H<M>, options: ThresholdScaleOptions) => {
	const max = Num.multiply(options.poor, OVERSHOOT)
	const at = Num.ReducerMin.combine(
		100,
		Num.ReducerMax.combine(0, Num.multiply(Num.divideUnsafe(options.value, max), 100)),
	)
	return h.div
		.attrs({ class: cn("relative py-0.5", options.className), role: "img", "aria-label": options.label })
		.children(
			SegmentedBar(h, {
				className: "w-full gap-px bg-transparent",
				total: max,
				segments: [
					{ key: "good", value: options.good, className: TONE_FILL.ok },
					{
						key: "needs",
						value: Num.subtract(options.poor, options.good),
						className: TONE_FILL.warn,
					},
					{ key: "poor", value: Num.subtract(max, options.poor), className: TONE_FILL.crit },
				],
			}),
			h.div.attrs({
				"aria-hidden": "true",
				class: "absolute inset-y-0 w-0.5 -translate-x-1/2 rounded-2xs bg-foreground",
				style: styleText({ left: `${at}%` }),
			}),
		)
}
