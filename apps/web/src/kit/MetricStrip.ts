// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { formatNumber, formatPercent } from "@maple/ui/lib/format"
import { cn } from "@maple/ui/lib/utils"
import {
	formatToolMetric,
	metricSpark,
	metricValue,
	type ToolDelta,
	toolDelta,
	toolMetricLabel,
} from "@maple/web-data/lib/tool-analytics"
import { Delta } from "@maple/views/kit/Delta"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { HStack } from "@maple/views/kit/Stack"
import { ToggleGroup } from "@maple/views/kit/ToggleGroup"
import { Typography } from "@maple/views/kit/Typography"
import { Number as Num, Array as Arr, Option } from "effect"
import type { ToolMetric, ToolPercentile, ToolSeriesPoint, ToolTotals } from "./tools/model"
import { StatRailItem } from "./StatRail"

// The tool metric strip (Effect UI), as `page/kit/tools/metric-strip`: four stat rail items that
// pick the drawn metric, the Duration tile's percentile toggle, and the strip's loading row.

const SPARK_WINDOW = 24

const TILE = "min-w-0 flex-1 border-l border-border first:border-l-0"

export type SelectableTileOptions<M> = Readonly<{
	eyebrow: string
	value: string
	spark: ReadonlyArray<number>
	subline: View.Content<M> | null
	isSelected: boolean
	onSelect: M
	ariaLabel?: string | undefined
	className: string
}>

/** A stat rail item with `onSelect`: the tile is a button that lights when its metric is drawn. */
export const SelectableTile = <M>(h: Html.H<M>, options: SelectableTileOptions<M>) =>
	StatRailItem(h, {
		eyebrow: options.eyebrow,
		value: options.value,
		spark: options.spark,
		sparkColor: "var(--primary)",
		subline: options.subline ?? undefined,
		onSelect: options.onSelect,
		isSelected: options.isSelected,
		ariaLabel: options.ariaLabel,
		className: options.className,
	})

/** The strip's four tiles while their read is out. */
export const MetricStripLoading = <M>(h: Html.H<M>) =>
	HStack(h, { align: "stretch", className: "border-b border-border" })
		.attr("aria-busy", "true")
		.children(
			Arr.map(Arr.range(1, 4), () =>
				h.div
					.class(cn("px-5 py-4", TILE))
					.children(
						Skeleton(h, { className: "h-3 w-16" }),
						HStack(h, { gap: "3", align: "end", justify: "between", className: "mt-3" }).children(
							Skeleton(h, { className: "h-7 w-20" }),
							Skeleton(h, { className: "h-7 w-24" }),
						),
						Skeleton(h, { className: "mt-3 h-3 w-28" }),
					),
			),
		)

const sublineText = <M>(h: Html.H<M>, children: ReadonlyArray<View.Content<M> | string>) =>
	HStack(h, { gap: "1.5", align: "center", inline: true, as: "span", className: "tabular-nums" }).children(
		children,
	)

/** The change in the metric's own unit, graded by `toolDelta`. */
const deltaValue = <M>(h: Html.H<M>, change: ToolDelta) =>
	Delta(h, {
		ratio: change.direction === "flat" ? 0 : change.direction === "up" ? 1 : -1,
		invert: change.direction === "up" ? !change.good : change.good,
		format: () => change.text,
	})

const deltaSubline = <M>(h: Html.H<M>, change: ToolDelta | null, windowLabel: string) =>
	change === null
		? null
		: sublineText(h, [
				deltaValue(h, change),
				Typography(h, { tone: "subtle" }).children("vs prev ", windowLabel),
			])

export const PERCENTILES = ["p50", "p90", "p95"] as const

export type MetricStripOptions<M> = Readonly<{
	totals: ToolTotals
	previous: ToolTotals | undefined
	series: ReadonlyArray<ToolSeriesPoint>
	metric: ToolMetric
	percentile: ToolPercentile
	allSessions: number
	windowLabel: string
	onSelectMetric: (metric: ToolMetric) => M
	/** The percentile toggle's roving tab stop; the owner keeps it. */
	percentileHighlight: number
	onPickPercentile: (percentile: ToolPercentile, index: number) => M
	onArrowPercentile: (index: number) => M
}>

/** Calls, Sessions, Error rate and Duration, each a tile that draws its metric in the chart. */
export const MetricStrip = <M>(h: Html.H<M>, options: MetricStripOptions<M>) => {
	const { totals, previous, series, percentile } = options
	const tile = (key: Exclude<ToolMetric, "duration">, eyebrow: string) => {
		const share =
			key === "sessions" && options.allSessions > 0
				? Num.divideUnsafe(totals.sessions, options.allSessions)
				: undefined
		return SelectableTile(h, {
			eyebrow,
			value: formatToolMetric(metricValue(totals, key, percentile), key),
			spark: metricSpark(series, key, percentile).slice(-SPARK_WINDOW),
			subline:
				share === undefined
					? deltaSubline(h, toolDelta(totals, previous, key, percentile), options.windowLabel)
					: sublineText(h, [
							h.span.children(formatPercent(share)),
							Typography(h, { tone: "subtle" }).children(
								"of all ",
								formatNumber(options.allSessions),
								" sessions",
							),
						]),
			isSelected: options.metric === key,
			onSelect: options.onSelectMetric(key),
			className: TILE,
		})
	}
	return h.div.class("flex flex-wrap border-b border-border @max-[900px]/page:flex-col").children(
		tile("calls", "Tool calls"),
		tile("sessions", "Sessions"),
		tile("error_rate", "Error rate"),
		h.div.class(cn("relative", TILE)).children(
			SelectableTile(h, {
				eyebrow: "Duration",
				value: formatToolMetric(totals[percentile], "duration"),
				spark: metricSpark(series, "duration", percentile).slice(-SPARK_WINDOW),
				subline: deltaSubline(
					h,
					toolDelta(totals, previous, "duration", percentile),
					options.windowLabel,
				),
				isSelected: options.metric === "duration",
				onSelect: options.onSelectMetric("duration"),
				ariaLabel: toolMetricLabel("duration", percentile),
				className: "h-full",
			}),
			ToggleGroup(h, {
				label: "Percentile",
				values: [percentile],
				highlightedIndex: options.percentileHighlight,
				// A click on the pressed percentile keeps it: the toggle never empties.
				onClick: (value, index) =>
					options.onPickPercentile(
						Option.getOrElse(
							Arr.findFirst(PERCENTILES, (p) => p === value),
							() => percentile,
						),
						index,
					),
				onArrow: options.onArrowPercentile,
				items: Arr.map(PERCENTILES, (value) => ({ value, label: value })),
				variant: "outline",
				size: "sm",
				className: "absolute top-3 right-5 p-px",
				itemClassName:
					"h-5 min-w-0 px-1.5 font-mono text-3xs uppercase sm:h-5 sm:min-w-0 sm:text-3xs",
			}),
		),
	)
}
