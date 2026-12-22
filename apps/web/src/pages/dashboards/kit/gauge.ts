import { EMPTY_VALUE, formatValueByUnit } from "@maple/ui/lib/format"
import { validateCssColor } from "@maple/ui/lib/sanitizers"
import { Number as Num, Array as Arr, Order, String as Str, Option } from "effect"

// A 270 degree segmented dial whose viewBox is fitted to what is drawn.

const CX = 120
const CY = 118
const R_OUTER = 88
const R_INNER = 58
const R_RIM = 93
const R_LABEL = 104
export const R_TICK_INNER = 89
export const R_TICK_OUTER = 96
const START_ANGLE = 135
const SWEEP = 270
const END_ANGLE = Num.sum(START_ANGLE, SWEEP)
const SEGMENT_COUNT = 56
const RIM_SEGMENT_COUNT = 96
const GAP_RATIO = 0.32
export const VALUE_Y = 108
const VALUE_FONT_SIZE = 28
export const LABEL_FONT_SIZE = 9
const MONO_ADVANCE = 0.6
const VALUE_MAX_WIDTH = Num.subtract(Num.multiply(R_INNER, 2), 12)
const BOUND_LABEL_DROP = 14
const BOX_PAD = 3
const MIN_LABEL_GAP_DEG = 16
export const GAUGE_CENTER = { x: CX, y: CY, holeRadius: Num.subtract(R_INNER, 2) }

const RAMP: ReadonlyArray<readonly [number, number, number, number]> = [
	[0, 86, 199, 88],
	[0.5, 232, 205, 58],
	[0.74, 242, 142, 44],
	[1, 233, 64, 56],
]

const rampColor = (fraction: number): string => {
	const x = fraction < 0 ? 0 : fraction > 1 ? 1 : fraction
	const index = Arr.findFirstIndex(
		RAMP,
		(stop, i) =>
			i < Num.decrement(RAMP.length) && x >= stop[0] && x <= (RAMP[Num.increment(i)]?.[0] ?? 1),
	)
	const lo = RAMP[Option.getOrElse(index, () => 0)] ?? [0, 0, 0, 0]
	const hi =
		RAMP[
			Option.match(index, {
				onNone: () => Num.decrement(RAMP.length),
				onSome: (at) => Num.increment(at),
			})
		] ?? lo
	const t = Num.divideUnsafe(Num.subtract(x, lo[0]), hi[0] !== lo[0] ? Num.subtract(hi[0], lo[0]) : 1)
	const channel = (i: 1 | 2 | 3) =>
		Num.round(Num.sum(lo[i], Num.multiply(Num.subtract(hi[i], lo[i]), t)), 0)
	return `rgb(${channel(1)}, ${channel(2)}, ${channel(3)})`
}

export const polar = (radius: number, degrees: number): { x: number; y: number } => {
	const radians = Num.divideUnsafe(Num.multiply(degrees, Math.PI), 180)
	return {
		x: Num.sum(CX, Num.multiply(radius, Math.cos(radians))),
		y: Num.sum(CY, Num.multiply(radius, Math.sin(radians))),
	}
}

const bladePoints = (startDeg: number, endDeg: number): string => {
	const a = polar(R_INNER, startDeg)
	const b = polar(R_OUTER, startDeg)
	const c = polar(R_OUTER, endDeg)
	const d = polar(R_INNER, endDeg)
	return `${a.x},${a.y} ${b.x},${b.y} ${c.x},${c.y} ${d.x},${d.y}`
}

const toNumber = (value: unknown): number | null => {
	if (value === null || value === undefined || typeof value === "object") return null
	const num = typeof value === "number" ? value : Number(value)
	return Number.isFinite(num) ? num : null
}

const scaleLabel = (value: number, unit: string | undefined): string =>
	Str.replace(/\.0(?=\D*$)/, "")(formatValueByUnit(value, unit))

const textWidth = (text: string, fontSize: number) =>
	Num.multiply(Num.multiply(text.length, fontSize), MONO_ADVANCE)

type Threshold = Readonly<{ value: number; color?: string | undefined }>

export type GaugeLabel = Readonly<{ value: number; text: string; x: number; y: number }>

export type GaugeOptions = Readonly<{
	min?: number | undefined
	max?: number | undefined
	unit?: string | undefined
	prefix?: string | undefined
	suffix?: string | undefined
	thresholds?: ReadonlyArray<Threshold> | undefined
}>

/** Colored thresholds ordered highest-first; empty when none declare a valid color. */
const coloredThresholdsOf = (
	thresholds: ReadonlyArray<Threshold> | undefined,
): ReadonlyArray<Readonly<{ value: number; color: string }>> => {
	if (thresholds === undefined || thresholds.length === 0) return []
	const valid = Arr.flatMap(thresholds, (threshold) => {
		const color = validateCssColor(threshold.color)
		return color === null || color === undefined ? [] : [{ value: threshold.value, color }]
	})
	return Arr.sort(
		valid,
		Order.flip(Order.mapInput(Order.Number, (entry: { readonly value: number }) => entry.value)),
	)
}

/** Resolve the color for a position on the arc: configured threshold band when present, else the default ramp. */
const bandColor = (
	fraction: number,
	min: number,
	span: number,
	thresholds: ReadonlyArray<Readonly<{ value: number; color: string }>>,
): string => {
	if (thresholds.length === 0) return rampColor(fraction)
	const at = Num.sum(min, Num.multiply(fraction, span))
	return Option.match(
		Arr.findFirst(thresholds, (threshold) => at >= threshold.value),
		{
			onSome: (threshold) => threshold.color,
			onNone: () => "var(--severity-info)",
		},
	)
}

/** The blades and the rim line, lit up to the value's fraction of the range. */
const arcs = (
	value: number | null,
	fraction: number,
	min: number,
	span: number,
	thresholds: ReadonlyArray<Readonly<{ value: number; color: string }>>,
) => {
	const slotAngle = Num.divideUnsafe(SWEEP, SEGMENT_COUNT)
	const gapAngle = Num.multiply(slotAngle, GAP_RATIO)
	const segments = Array.from({ length: SEGMENT_COUNT }, (_, index) => {
		const slotStart = Num.sum(START_ANGLE, Num.multiply(index, slotAngle))
		const mid = Num.divideUnsafe(Num.sum(index, 0.5), SEGMENT_COUNT)
		return {
			points: bladePoints(
				Num.sum(slotStart, Num.divideUnsafe(gapAngle, 2)),
				Num.subtract(Num.sum(slotStart, slotAngle), Num.divideUnsafe(gapAngle, 2)),
			),
			filled: value !== null && mid <= fraction,
			color: bandColor(mid, min, span, thresholds),
		}
	})
	const rim = Array.from({ length: RIM_SEGMENT_COUNT }, (_, index) => {
		const from = Num.divideUnsafe(index, RIM_SEGMENT_COUNT)
		const to = Num.divideUnsafe(Num.increment(index), RIM_SEGMENT_COUNT)
		return {
			a: polar(R_RIM, Num.sum(START_ANGLE, Num.multiply(from, SWEEP))),
			b: polar(R_RIM, Num.sum(START_ANGLE, Num.multiply(to, SWEEP))),
			color: bandColor(Num.divideUnsafe(Num.sum(from, to), 2), min, span, thresholds),
		}
	})
	return { segments, rim }
}

/** Ticks for the bounds and every in-range threshold; labels only where they clear their neighbours. */
const scale = (min: number, max: number, span: number, options: GaugeOptions) => {
	const angleFor = (tickValue: number) =>
		Num.sum(START_ANGLE, Num.multiply(Num.divideUnsafe(Num.subtract(tickValue, min), span), SWEEP))
	const ticks = Arr.map(
		Arr.dedupeWith(
			Arr.filter(
				[min, max, ...Arr.map(options.thresholds ?? [], (threshold) => threshold.value)],
				(tickValue) => tickValue >= min && tickValue <= max,
			),
			(a, b) => a === b,
		),
		(tickValue) => ({ value: tickValue, angle: angleFor(tickValue) }),
	)
	const boundLabels: ReadonlyArray<GaugeLabel> = Arr.map([min, max], (boundValue, index) => {
		const end = polar(
			Num.divideUnsafe(Num.sum(R_INNER, R_OUTER), 2),
			index === 0 ? START_ANGLE : END_ANGLE,
		)
		return {
			value: boundValue,
			text: scaleLabel(boundValue, options.unit),
			x: end.x,
			y: Num.sum(end.y, BOUND_LABEL_DROP),
		}
	})
	const labels = Arr.map(
		Arr.reduce<{ value: number; angle: number }, ReadonlyArray<{ value: number; angle: number }>>(
			Arr.filter(ticks, (tick) => tick.value !== min && tick.value !== max),
			[],
			(placed, tick) =>
				Arr.some(
					[START_ANGLE, END_ANGLE, ...Arr.map(placed, (p) => p.angle)],
					(angle) => Math.abs(Num.subtract(angle, tick.angle)) < MIN_LABEL_GAP_DEG,
				)
					? placed
					: [...placed, tick],
		),
		(tick): GaugeLabel => {
			const point = polar(R_LABEL, tick.angle)
			return { value: tick.value, text: scaleLabel(tick.value, options.unit), x: point.x, y: point.y }
		},
	)
	return { ticks, boundLabels, labels }
}

/** A full arc when none is set: `percent` values are a 0 to 1 share. */
export const defaultGaugeMax = (unit: string | undefined): number => (unit === "percent" ? 1 : 100)

/** Everything the dial draws. */
export const gaugeGeometry = (rawValue: unknown, options: GaugeOptions) => {
	const value = toNumber(rawValue)
	const min = options.min ?? 0
	const max = options.max ?? defaultGaugeMax(options.unit)
	const span = Num.subtract(max, min) > 0 ? Num.subtract(max, min) : 1
	const fraction =
		value !== null
			? Num.ReducerMin.combine(
					1,
					Num.ReducerMax.combine(0, Num.divideUnsafe(Num.subtract(value, min), span)),
				)
			: 0
	const formattedValue =
		value !== null
			? `${options.prefix ?? ""}${formatValueByUnit(value, options.unit)}${options.suffix ?? ""}`
			: EMPTY_VALUE
	const valueFontSize = Num.ReducerMin.combine(
		VALUE_FONT_SIZE,
		Num.divideUnsafe(VALUE_MAX_WIDTH, Num.multiply(formattedValue.length, MONO_ADVANCE)),
	)
	const coloredThresholds = coloredThresholdsOf(options.thresholds)
	const { segments, rim } = arcs(value, fraction, min, span, coloredThresholds)
	const { ticks, boundLabels, labels } = scale(min, max, span, options)
	const widestLabel = Arr.reduce(labels, 0, (width, label) =>
		Num.ReducerMax.combine(width, textWidth(label.text, LABEL_FONT_SIZE)),
	)
	const halfWidth = Num.ReducerMax.combineAll([
		R_TICK_OUTER,
		labels.length > 0 ? Num.sum(R_LABEL, Num.divideUnsafe(widestLabel, 2)) : 0,
		Num.divideUnsafe(textWidth(formattedValue, valueFontSize), 2),
	])
	const top = Num.ReducerMin.combine(
		Num.subtract(CY, R_TICK_OUTER),
		labels.length > 0 ? Num.subtract(Num.subtract(CY, R_LABEL), Num.multiply(LABEL_FONT_SIZE, 0.7)) : CY,
	)
	const bottom = Num.sum(boundLabels[0]?.y ?? 0, Num.multiply(LABEL_FONT_SIZE, 0.7))
	const box = {
		x: Num.subtract(Num.subtract(CX, halfWidth), BOX_PAD),
		y: Num.subtract(top, BOX_PAD),
		width: Num.sum(Num.multiply(halfWidth, 2), Num.multiply(BOX_PAD, 2)),
		height: Num.sum(Num.subtract(bottom, top), Num.multiply(BOX_PAD, 2)),
	}
	return { formattedValue, valueFontSize, segments, rim, ticks, labels: [...boundLabels, ...labels], box }
}
