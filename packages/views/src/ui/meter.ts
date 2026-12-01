import { TONE_FILL, type Tone } from "@maple/ui/lib/tone"
import { cn } from "@maple/ui/lib/utils"
import {
	backdropBarLeftStyles,
	backdropBarRightStyles,
	backdropBarStyles,
	levelMeterPipBadStyles,
	levelMeterPipGoodStyles,
	levelMeterPipMidStyles,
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

// Horizontal bars for a share of a whole: a single `meter`, a `segmentedBar` of parts, a
// `backdropBar` behind a row, and a stepped `levelMeter`.

/** Width for a fraction: clamped to 0..1, and a non-zero value is never thinner than `minVisible`%. */
export const widthPercent = (fraction: number, minVisible: number): number =>
	!Number.isFinite(fraction) || fraction <= 0 ? 0 : Math.max(Math.min(fraction, 1) * 100, minVisible)

export interface MeterOptions {
	readonly value: number
	readonly max?: number | undefined
	readonly minVisible?: number | undefined
	readonly tone?: Tone | undefined
	/** The track: the `surface-strong` wash, the solid `muted` grey, or the tone's own wash. */
	readonly track?: "default" | "muted" | "tone" | undefined
	readonly corners?: keyof typeof meterCornerStyles | undefined
	readonly fillClassName?: string | undefined
	readonly className?: string | undefined
	/** Accessible name; the bar is decorative without one. */
	readonly label?: string | undefined
}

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

export interface BarSegment {
	readonly key: string
	readonly value: number
	readonly className?: string | undefined
	readonly color?: string | undefined
	readonly title?: string | undefined
}

export const segmentStyle = (
	segment: BarSegment,
	sum: number,
	minVisible: number,
): Record<string, string> => {
	const width = `${Math.max((segment.value / sum) * 100, minVisible)}%`
	if (segment.color === undefined) return { width }
	return { width, "background-color": segment.color }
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

/** The classes of a bar's fill pinned to the left of its `relative` track, sized by an inline width. */
export const barFillClass = (className?: string): string =>
	cn("absolute inset-y-0 left-0 rounded-xs", className)

/** Which end of a level scale is the good one, for `ramp`. */
export type LevelRamp = "low-is-good" | "high-is-good"

/** Lit pips by where the level sits: the bottom two fifths, the middle fifth or the top two. */
export const rampFill = (value: number, max: number, ramp: LevelRamp): string => {
	const fraction = max > 0 ? value / max : 0
	if (fraction > 0.4 && fraction <= 0.6) return levelMeterPipMidStyles
	const isLow = fraction <= 0.4
	return isLow === (ramp === "low-is-good") ? levelMeterPipGoodStyles : levelMeterPipBadStyles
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
