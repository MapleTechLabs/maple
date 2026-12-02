import { TONE_FILL } from "@maple/ui/lib/tone"
import { cn } from "@maple/ui/lib/utils"
import {
	backdropBarLeftStyles,
	backdropBarRightStyles,
	backdropBarStyles,
	levelMeterPipOffStyles,
	levelMeterPipOnStyles,
	levelMeterPipStyles,
	levelMeterStyles,
	meterFillStyles,
	meterFillUntonedStyles,
	meterCornerStyles,
	meterStyles,
	meterToneTrackStyles,
	segmentedBarSegmentStyles,
	segmentedBarStyles,
} from "./meter.styles"
import type { Html, HtmlBuilder } from "foldkit/html"
import { Array as Arr } from "effect"
import {
	widthPercent,
	segmentStyle,
	type BarSegment,
	rampFill,
	type LevelRamp,
	type MeterOptions,
} from "./meter.helpers"
export {
	widthPercent,
	segmentStyle,
	type BarSegment,
	rampFill,
	type LevelRamp,
	barFillClass,
	type MeterOptions,
} from "./meter.helpers"

export const meter = <M>(h: HtmlBuilder<M>, options: MeterOptions): Html => {
	const max = options.max ?? 1
	const fraction = max > 0 ? options.value / max : 0
	const label = options.label
	return h.div(
		[
			h.Class(
				cn(
					meterStyles,
					options.track === "muted" && "bg-muted",
					options.track === "tone" && meterToneTrackStyles[options.tone ?? "neutral"],
					meterCornerStyles[options.corners ?? "pill"],
					options.className,
				),
			),
			h.DataAttribute("slot", "meter"),
			...(label
				? [
						h.Role("meter"),
						h.AriaLabel(label),
						h.Attribute("aria-valuenow", String(options.value)),
						h.Attribute("aria-valuemin", "0"),
						h.Attribute("aria-valuemax", String(max)),
					]
				: [h.AriaHidden(true)]),
		],
		[
			h.div([
				h.Class(
					cn(
						meterFillStyles,
						options.tone ? TONE_FILL[options.tone] : meterFillUntonedStyles,
						options.fillClassName,
					),
				),
				h.Style({ width: `${widthPercent(fraction, options.minVisible ?? 1.5)}%` }),
			]),
		],
	)
}

const segmentView = <M>(h: HtmlBuilder<M>, segment: BarSegment, sum: number, minVisible: number): Html =>
	h.div([
		...(segment.title === undefined ? [] : [h.Title(segment.title)]),
		h.Class(cn(segmentedBarSegmentStyles, segment.className)),
		h.Style(segmentStyle(segment, sum, minVisible)),
	])

/** Stacked composition bar: each segment's width is its share of the total. */
export const segmentedBar = <M>(
	h: HtmlBuilder<M>,
	options: {
		readonly segments: ReadonlyArray<BarSegment>
		readonly total?: number
		readonly minVisible?: number
		readonly label?: string
		readonly className?: string
	},
): Html => {
	const sum = options.total ?? Arr.reduce(options.segments, 0, (acc, s) => acc + Math.max(0, s.value))
	const label = options.label
	return h.div(
		[
			h.Class(cn(segmentedBarStyles, options.className)),
			h.DataAttribute("slot", "segmented-bar"),
			...(label ? [h.Role("img"), h.AriaLabel(label)] : [h.AriaHidden(true)]),
		],
		sum > 0
			? Arr.map(
					Arr.filter(options.segments, (segment) => segment.value > 0),
					(segment) => segmentView(h, segment, sum, options.minVisible ?? 0),
				)
			: [],
	)
}

/** `BackdropBar`: a share-of-max bar behind a row's text; nothing for a zero share. */
export const backdropBar = <M>(
	h: HtmlBuilder<M>,
	options: Readonly<{ value: number; max?: number; align?: "left" | "right"; className?: string }>,
): Html | null => {
	const max = options.max ?? 1
	const width = widthPercent(max > 0 ? options.value / max : 0, 0)
	if (width === 0) return null
	return h.div([
		h.AriaHidden(true),
		h.DataAttribute("slot", "backdrop-bar"),
		h.Class(
			cn(
				backdropBarStyles,
				(options.align ?? "left") === "left" ? backdropBarLeftStyles : backdropBarRightStyles,
				options.className,
			),
		),
		h.Style({ width: `calc(${width}% - 0.5rem)` }),
	])
}

/**
 * `LevelMeter`: a rating as `max` pips with the first `value` lit, such as a price from 1 to 5.
 * `ramp` colours the lit pips green, amber or red by level, green at the end named good.
 */
export const levelMeter = <M>(
	h: HtmlBuilder<M>,
	options: Readonly<{
		value: number
		max?: number
		label: string
		ramp?: LevelRamp
		className?: string
	}>,
): Html => {
	const max = options.max ?? 5
	const litFill =
		options.ramp === undefined ? levelMeterPipOnStyles : rampFill(options.value, max, options.ramp)
	return h.div(
		[
			h.Class(cn(levelMeterStyles, options.className)),
			h.DataAttribute("slot", "level-meter"),
			h.Role("img"),
			h.AriaLabel(options.label),
		],
		Arr.makeBy(max, (index) =>
			h.div([
				h.Class(cn(levelMeterPipStyles, index < options.value ? litFill : levelMeterPipOffStyles)),
			]),
		),
	)
}
