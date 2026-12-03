// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "@effect/ui/html"
import type { Message as ChartMessage } from "@maple/views/charts/chart"
import { Sparkline } from "@maple/views/kit/charts/Sparkline"
import { Array as Arr } from "effect"

// The line spark the tool tables and panels draw per row (Effect UI), as `page/kit/tools/spark`.
// Sparks keep no hover state the owner reads, so their messages map to one the owner ignores.

export type ToolSparkOptions<M> = Readonly<{
	chartId: string
	values: ReadonlyArray<number>
	/** Resolved for the canvas. */
	color: string
	onMessage: (message: ChartMessage) => M
	className: string
	fillOpacity: readonly [start: number, end: number]
	isFramedWhenEmpty?: boolean | undefined
}>

/** One row's spark. */
export const ToolSpark = <M>(h: Html.H<M>, options: ToolSparkOptions<M>) =>
	Sparkline(h, {
		chartId: options.chartId,
		values: options.values,
		color: options.color,
		className: options.className,
		revision: 0,
		fillOpacity: options.fillOpacity,
		isFramedWhenEmpty: options.isFramedWhenEmpty === true,
		onMessage: options.onMessage,
	})

/** The tools table's Volume cell: the last 24 buckets, framed even when the row is all zeros. */
export const VolumeSparkCell = <M>(
	h: Html.H<M>,
	options: Readonly<{
		chartId: string
		values: ReadonlyArray<number>
		color: string
		onMessage: (message: ChartMessage) => M
	}>,
) =>
	h.span.class("hidden h-[22px] w-28 shrink-0 @min-[720px]/panel:block").children(
		ToolSpark(h, {
			...options,
			values: Arr.takeRight(options.values, 24),
			className: "size-full",
			fillOpacity: [0.35, 0],
			isFramedWhenEmpty: true,
		}),
	)
