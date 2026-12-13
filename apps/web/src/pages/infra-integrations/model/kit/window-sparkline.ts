import { toEpochMs } from "@maple/ui/lib/time-format"
import { Number as Num, Array as Arr, Order } from "effect"

// A thin line sparkline placed on the time window: a few recent buckets sit at the right end,
// and a missing bucket (or a null value) breaks the line instead of being bridged.

export type SparkPoint = Readonly<{ bucket: string; value: number | null }>

export type SparkWindow = Readonly<{ startMs: number; endMs: number; bucketMs: number }>

const WIDTH = 100

const HEIGHT = 28

/** Keeps the stroke inside the box at the extremes. */
const PAD = 2

/**
 * Each unbroken run of points as `[x, y]` in a 100 x 28 box, x by timestamp across the window.
 * `floor` pins the bottom of the scale (0 for a share or a count), so noise stays small.
 */
export const sparkSegments = (
	points: ReadonlyArray<SparkPoint>,
	window: SparkWindow,
	floor?: number,
): ReadonlyArray<ReadonlyArray<readonly [number, number]>> => {
	const span = Num.subtract(window.endMs, window.startMs)
	const placed = Arr.sort(
		Arr.filter(
			Arr.map(points, (point) => ({ at: toEpochMs(point.bucket), value: point.value })),
			(point) => Number.isFinite(point.at),
		),
		Order.mapInput(Order.Number, (point: { readonly at: number }) => point.at),
	)
	const values = Arr.flatMap(placed, (point) =>
		point.value === null || !Number.isFinite(point.value) ? [] : [point.value],
	)
	if (span <= 0 || values.length === 0) return []
	const min = Num.ReducerMin.combineAll([...values, ...(floor === undefined ? [] : [floor])])
	const max = Num.ReducerMax.combineAll(values)
	const x = (at: number) =>
		Num.ReducerMin.combine(
			Num.ReducerMax.combine(
				Num.multiply(Num.divideUnsafe(Num.subtract(at, window.startMs), span), WIDTH),
				0,
			),
			WIDTH,
		)
	const y = (value: number) =>
		max === min
			? Num.divideUnsafe(HEIGHT, 2)
			: Num.sum(
					PAD,
					Num.multiply(
						Num.subtract(1, Num.divideUnsafe(Num.subtract(value, min), Num.subtract(max, min))),
						Num.subtract(HEIGHT, Num.multiply(PAD, 2)),
					),
				)
	return Arr.filter(
		Arr.reduce<(typeof placed)[number], ReadonlyArray<ReadonlyArray<readonly [number, number]>>>(
			placed,
			[],
			(runs, point, index) => {
				if (point.value === null || !Number.isFinite(point.value)) return [...runs, []]
				const previous = placed[Num.decrement(index)]
				const isGap =
					previous === undefined ||
					Num.subtract(point.at, previous.at) > Num.multiply(window.bucketMs, 1.5)
				const xy: readonly [number, number] = [x(point.at), y(point.value)]
				const last = runs[Num.decrement(runs.length)]
				return isGap || last === undefined ? [...runs, [xy]] : [...runs.slice(0, -1), [...last, xy]]
			},
		),
		(run) => run.length > 0,
	)
}

/** The `d` of the runs: lines, and a lone point as a dot. */
export const sparkPath = (runs: ReturnType<typeof sparkSegments>): string =>
	Arr.join(
		Arr.map(runs, (run) =>
			// A lone point draws as a dot through the round cap.
			run.length === 1
				? `M${run[0]?.[0] ?? 0} ${run[0]?.[1] ?? 0} h0.01`
				: Arr.join(
						Arr.map(run, ([px, py], index) => `${index === 0 ? "M" : "L"}${px} ${py}`),
						" ",
					),
		),
		" ",
	)

export type WindowSparklineOptions = Readonly<{
	points: ReadonlyArray<SparkPoint>
	window: SparkWindow
	/** A CSS colour for the stroke; `currentColor` takes the class's text colour. */
	color: string
	className?: string
	label?: string
	floor?: number
}>
