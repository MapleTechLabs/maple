// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Mount, UiSchema } from "effect/ui"
import type { Html } from "effect/ui/html"
import { formatNumber } from "@maple/ui/lib/format"
import { cn } from "@maple/ui/lib/utils"
import { Number as Num, Array as Arr, Effect, Queue, Schema, Stream, Option } from "effect"
import { formatValue, type RangeUnit } from "./range-format"
import type { RangeBucket } from "./range-distribution"
import { styleText } from "../style-text"

// `RangeHistogram` (Effect UI), as `../../ui/filters/range-histogram`: the distribution above a
// range's inputs. A press on one bar sets "at least this"; a drag across bars sets both bounds;
// hover names the bucket, and a drag in progress tints the range it would select.

export type { RangeBucket } from "./range-distribution"

/** What the bars report; the caller keeps `hoveredIndex` and `dragStart` and applies a selection. */
export const RangeHistogramEvent = UiSchema.TaggedEnum({
	/** The bar under the pointer; `dragStart` is the bar a press went down on, while it is held. */
	PointedHistogramBar: { index: Schema.Number, dragStart: Schema.optional(Schema.Number) },
	LeftHistogram: {},
	SelectedHistogramRange: {
		min: Schema.UndefinedOr(Schema.Number),
		max: Schema.UndefinedOr(Schema.Number),
	},
})
export type RangeHistogramEvent = typeof RangeHistogramEvent.Type

const Bound = Schema.Struct({ from: Schema.Number, to: Schema.Number, unbounded: Schema.Boolean })

/** A count bucket's last member is `to - 1`: the bound a selection writes. */
const lastOfBound = (bound: typeof Bound.Type, isCount: boolean): number =>
	isCount ? Num.decrement(bound.to) : bound.to

/** Pointer capture on the bars: one event per press, move, release and leave. */
export const TrackRangeHistogram = Mount.makeStream(
	"TrackRangeHistogram",
	{ args: { bounds: Schema.Array(Bound), isCount: Schema.Boolean } },
	(element: HTMLElement, { bounds, isCount }) =>
		Stream.callback<RangeHistogramEvent>((queue) =>
			Effect.acquireRelease(
				Effect.sync(() => {
					const state = { dragStart: -1 }
					const indexAt = (clientX: number): number => {
						const rect = element.getBoundingClientRect()
						if (rect.width === 0) return 0
						const ratio = Num.divideUnsafe(Num.subtract(clientX, rect.left), rect.width)
						return Num.ReducerMin.combine(
							Num.decrement(bounds.length),
							Num.ReducerMax.combine(0, Math.floor(Num.multiply(ratio, bounds.length))),
						)
					}
					const onDown = (event: PointerEvent) => {
						state.dragStart = indexAt(event.clientX)
						Queue.offerUnsafe(
							queue,
							RangeHistogramEvent.PointedHistogramBar({
								index: state.dragStart,
								dragStart: state.dragStart,
							}),
						)
						element.setPointerCapture(event.pointerId)
					}
					const onMove = (event: PointerEvent) =>
						Queue.offerUnsafe(
							queue,
							RangeHistogramEvent.PointedHistogramBar({
								index: indexAt(event.clientX),
								dragStart: state.dragStart === -1 ? undefined : state.dragStart,
							}),
						)
					const onUp = (event: PointerEvent) => {
						if (state.dragStart === -1) return
						const end = indexAt(event.clientX)
						const lo = Num.ReducerMin.combine(state.dragStart, end)
						const hi = Num.ReducerMax.combine(state.dragStart, end)
						state.dragStart = -1
						const bottom = bounds[lo]
						const top = bounds[hi]
						if (bottom === undefined || top === undefined) return
						Queue.offerUnsafe(
							queue,
							RangeHistogramEvent.SelectedHistogramRange({
								min: bottom.from,
								max: lo === hi || top.unbounded ? undefined : lastOfBound(top, isCount),
							}),
						)
					}
					const onLeave = () => Queue.offerUnsafe(queue, RangeHistogramEvent.LeftHistogram())
					// A cancelled gesture (scroll took over, capture lost) ends the drag without selecting.
					const onCancel = () => {
						state.dragStart = -1
						onLeave()
					}
					element.addEventListener("pointerdown", onDown)
					element.addEventListener("pointermove", onMove)
					element.addEventListener("pointerup", onUp)
					element.addEventListener("pointerleave", onLeave)
					element.addEventListener("pointercancel", onCancel)
					return () => {
						element.removeEventListener("pointerdown", onDown)
						element.removeEventListener("pointermove", onMove)
						element.removeEventListener("pointerup", onUp)
						element.removeEventListener("pointerleave", onLeave)
						element.removeEventListener("pointercancel", onCancel)
					}
				}),
				(release) => Effect.sync(release),
			),
		),
)

export type RangeHistogramOptions<M> = Readonly<{
	buckets: ReadonlyArray<RangeBucket>
	unit: RangeUnit
	unitLabel: string
	title: string
	minValue: number | undefined
	maxValue: number | undefined
	/** The bar under the pointer, which the readout names. */
	hoveredIndex: number | undefined
	/** The bar a held press went down on: the drag's other end. */
	dragStart?: number | undefined
	toMessage: (event: RangeHistogramEvent) => M
}>

/** The readout, the bars and the axis; `null` with no buckets. */
export const RangeHistogram = <M>(h: Html.H<M>, options: RangeHistogramOptions<M>) => {
	const { buckets, unit } = options
	const first = buckets[0]
	const last = buckets.at(-1)
	if (first === undefined || last === undefined) return null
	const peak = Num.ReducerMax.combineAll([...Arr.map(buckets, (bucket) => bucket.count), 1])
	const total = Arr.reduce(buckets, 0, (sum, bucket) => Num.sum(sum, bucket.count))
	const lastOf = (bucket: RangeBucket): number => (unit === "count" ? Num.decrement(bucket.to) : bucket.to)
	const describe = (bucket: RangeBucket): string => {
		if (bucket.unbounded === true) return `≥ ${formatValue(bucket.from, unit)}`
		if (lastOf(bucket) === bucket.from) return formatValue(bucket.from, unit)
		return `${formatValue(bucket.from, unit)} – ${formatValue(lastOf(bucket), unit)}`
	}
	// While dragging, the pending selection is previewed instead of the applied one.
	const preview =
		options.dragStart !== undefined && options.hoveredIndex !== undefined
			? {
					lo: Num.ReducerMin.combine(options.dragStart, options.hoveredIndex),
					hi: Num.ReducerMax.combine(options.dragStart, options.hoveredIndex),
				}
			: undefined
	const hasSelection =
		options.minValue !== undefined || options.maxValue !== undefined || preview !== undefined
	const isSelected = (bucket: RangeBucket, index: number): boolean => {
		if (preview !== undefined) return index >= preview.lo && index <= preview.hi
		if (options.minValue === undefined && options.maxValue === undefined) return false
		return (
			(options.maxValue === undefined ||
				bucket.from < (unit === "count" ? Num.increment(options.maxValue) : options.maxValue)) &&
			(options.minValue === undefined || bucket.to > options.minValue)
		)
	}
	const hovered = Option.getOrUndefined(
		Option.map(Option.fromUndefinedOr(options.hoveredIndex), (hoveredIndex) => buckets[hoveredIndex]),
	)
	const middle = buckets[Math.floor(Num.divideUnsafe(buckets.length, 2))] ?? first
	const bounds = Arr.map(buckets, (bucket) => ({
		from: bucket.from,
		to: bucket.to,
		unbounded: bucket.unbounded === true,
	}))
	return h.div.children(
		h.div
			.class("mb-1 flex h-4 items-center justify-between text-3xs tabular-nums text-muted-foreground")
			.children(
				...(hovered === undefined
					? [h.span.children(formatNumber(total), " ", options.unitLabel)]
					: [
							h.span.children(describe(hovered)),
							h.span.class("text-foreground").children(formatNumber(hovered.count)),
						]),
			),
		h.div
			// New buckets (a facets refetch) remount the handlers, which captured the old bounds.
			.key(
				Arr.join(
					Arr.map(bounds, (bound) => `${bound.from}-${bound.to}${bound.unbounded ? "+" : ""}`),
					",",
				),
			)
			.attrs({
				"aria-label": `${options.title} distribution across ${buckets.length} buckets, from ${formatValue(first.from, unit)} to ${last.unbounded === true ? `over ${formatValue(last.from, unit)}` : formatValue(lastOf(last), unit)}`,
				class: "flex h-8 cursor-crosshair touch-none items-end gap-px",
				role: "img",
			})
			.onMount(
				TrackRangeHistogram({ bounds, isCount: unit === "count" }).pipe(Mount.map(options.toMessage)),
			)
			.children(
				Arr.map(buckets, (bucket, index) =>
					h.div.key(String(bucket.from)).attrs({
						class: cn(
							"min-w-px flex-1 rounded-t-2xs motion-safe:transition-[height] duration-150",
							index === options.hoveredIndex
								? "bg-foreground/60"
								: isSelected(bucket, index)
									? "bg-primary/70"
									: hasSelection
										? "bg-muted-foreground/15"
										: "bg-muted-foreground/30",
						),
						style: styleText({
							height: `${bucket.count === 0 ? 2 : Num.ReducerMax.combine(8, Num.multiply(Math.sqrt(Num.divideUnsafe(bucket.count, peak)), 100))}%`,
						}),
					}),
				),
			),
		h.div
			.class("mt-1 flex justify-between text-3xs tabular-nums text-foreground-subtle")
			.children(
				h.span.children(formatValue(first.from, unit)),
				h.span.children(formatValue(middle.from, unit)),
				h.span.children(
					last.unbounded === true
						? `${formatValue(last.from, unit)}+`
						: formatValue(lastOf(last), unit),
				),
			),
	)
}
