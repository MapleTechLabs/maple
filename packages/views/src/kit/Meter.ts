// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "effect/ui/html"
import { TONE_FILL } from "@maple/ui/lib/tone"
import { cn } from "@maple/ui/lib/utils"
import { Number as Num, Array as Arr } from "effect"
import {
	type BarSegment,
	type LevelRamp,
	type MeterOptions,
	rampFill,
	segmentStyle,
	widthPercent,
} from "./meter.helpers"
import {
	backdropBarLeftStyles,
	backdropBarRightStyles,
	backdropBarStyles,
	levelMeterPipOffStyles,
	levelMeterPipOnStyles,
	levelMeterPipStyles,
	levelMeterStyles,
	meterCornerStyles,
	meterFillStyles,
	meterFillUntonedStyles,
	meterStyles,
	meterToneTrackStyles,
	segmentedBarSegmentStyles,
	segmentedBarStyles,
} from "./meter.styles"
import { styleText } from "./style-text"

// Horizontal bars for a share of a whole (Effect UI), as `../ui/meter` draws them: a single
// `Meter`, a `SegmentedBar` of parts, a `BackdropBar` behind a row, and a stepped `LevelMeter`.

export { barFillClass, type BarSegment, type LevelRamp, type MeterOptions } from "./meter.helpers"

export const Meter = <M>(h: Html.H<M>, options: MeterOptions) => {
	const max = options.max ?? 1
	const fraction = max > 0 ? Num.divideUnsafe(options.value, max) : 0
	const label = options.label
	const isNamed = label !== undefined && label !== ""
	return h.div
		.attrs({
			class: cn(
				meterStyles,
				options.track === "muted" && "bg-muted",
				options.track === "tone" && meterToneTrackStyles[options.tone ?? "neutral"],
				meterCornerStyles[options.corners ?? "pill"],
				options.className,
			),
			"data-slot": "meter",
			...(isNamed
				? {
						role: "meter",
						"aria-label": label,
						"aria-valuenow": String(options.value),
						"aria-valuemin": "0",
						"aria-valuemax": String(max),
						"aria-valuetext": options.valueText,
					}
				: { "aria-hidden": "true" }),
		})
		.children(
			h.div.attrs({
				class: cn(
					meterFillStyles,
					options.tone ? TONE_FILL[options.tone] : meterFillUntonedStyles,
					options.fillClassName,
				),
				style: styleText({ width: `${widthPercent(fraction, options.minVisible ?? 1.5)}%` }),
			}),
		)
}

export type SegmentedBarOptions = Readonly<{
	segments: ReadonlyArray<BarSegment>
	total?: number | undefined
	minVisible?: number | undefined
	label?: string | undefined
	className?: string | undefined
}>

/** Stacked composition bar: each segment's width is its share of the total. */
export const SegmentedBar = <M>(h: Html.H<M>, options: SegmentedBarOptions) => {
	const sum =
		options.total ??
		Arr.reduce(options.segments, 0, (acc, s) => Num.sum(acc, Num.ReducerMax.combine(0, s.value)))
	const label = options.label
	const isNamed = label !== undefined && label !== ""
	return h.div
		.attrs({
			class: cn(segmentedBarStyles, options.className),
			"data-slot": "segmented-bar",
			...(isNamed ? { role: "img", "aria-label": label } : { "aria-hidden": "true" }),
		})
		.children(
			sum > 0
				? Arr.map(
						Arr.filter(options.segments, (segment) => segment.value > 0),
						(segment) =>
							h.div.attrs({
								title: segment.title,
								class: cn(segmentedBarSegmentStyles, segment.className),
								style: styleText(segmentStyle(segment, sum, options.minVisible ?? 0)),
							}),
					)
				: [],
		)
}

/** `BackdropBar`: a share-of-max bar behind a row's text; nothing (`null`) for a zero share. */
export const BackdropBar = <M>(
	h: Html.H<M>,
	options: Readonly<{
		value: number
		max?: number | undefined
		align?: "left" | "right" | undefined
		className?: string | undefined
	}>,
) => {
	const max = options.max ?? 1
	const width = widthPercent(max > 0 ? Num.divideUnsafe(options.value, max) : 0, 0)
	if (width === 0) return null
	return h.div.attrs({
		"aria-hidden": "true",
		"data-slot": "backdrop-bar",
		class: cn(
			backdropBarStyles,
			(options.align ?? "left") === "left" ? backdropBarLeftStyles : backdropBarRightStyles,
			options.className,
		),
		style: styleText({ width: `calc(${width}% - 0.5rem)` }),
	})
}

/**
 * `LevelMeter`: a rating as `max` pips with the first `value` lit, such as a price from 1 to 5.
 * `ramp` colours the lit pips green, amber or red by level, green at the end named good.
 */
export const LevelMeter = <M>(
	h: Html.H<M>,
	options: Readonly<{
		value: number
		max?: number | undefined
		label: string
		ramp?: LevelRamp | undefined
		className?: string | undefined
	}>,
) => {
	const max = options.max ?? 5
	const litFill =
		options.ramp === undefined ? levelMeterPipOnStyles : rampFill(options.value, max, options.ramp)
	return h.div
		.attrs({
			class: cn(levelMeterStyles, options.className),
			"data-slot": "level-meter",
			role: "img",
			"aria-label": options.label,
		})
		.children(
			Arr.makeBy(max, (index) =>
				h.div.class(
					cn(levelMeterPipStyles, index < options.value ? litFill : levelMeterPipOffStyles),
				),
			),
		)
}
