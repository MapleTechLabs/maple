// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Local metrics page's grid of metric preview cards, virtualized by row. */
import { ceil } from "@maple/math"
import { Mount } from "effect/ui"
import type { Html } from "effect/ui/html"
import { refreshingClass } from "@maple/ui/lib/refreshing"
import { validateCssColor } from "@maple/ui/lib/sanitizers"
import { cn } from "@maple/ui/lib/utils"
import { resolveColor, type ThemeColors } from "@maple/views/kit/charts/ChartEnv"
import { Sparkline } from "@maple/views/kit/charts/Sparkline"
import { Badge } from "@maple/views/kit/Display"
import { MetricTypeBadge } from "@maple/views/kit/MetricType"
import { SelectableRow } from "@maple/views/kit/SelectableRow"
import { ServiceLabel } from "@maple/views/kit/ServiceLabel"
import { HStack } from "@maple/views/kit/Stack"
import { TruncatedText } from "@maple/views/kit/TruncatedText"
import { Typography } from "@maple/views/kit/Typography"
import { styleText } from "@maple/views/kit/style-text"
import { METRIC_TYPE_COLORS } from "@maple/views/kit/metric-type.helpers"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { Number as Num, Array as Arr, Effect, Queue, Stream } from "effect"
import { humanizeUnit, isCounter } from "../../lib/units"
import { hrefFor } from "../../route"
import type { MetricEntry } from "./catalog"
import {
	CARD_ROW_HEIGHT,
	columnsFor,
	type GridViewport,
	previewValues,
	sparklineValues,
	visibleRows,
} from "./derive"
import type { SparklinePoint } from "./fetch"

/** The grid scroller's size (a `ResizeObserver`) and scroll offset, as they change. */
export const MeasureMetricsGrid = Mount.makeStream("MeasureLocalMetricsGrid", {}, (element: HTMLElement) =>
	Stream.callback<GridViewport>((queue) =>
		Effect.acquireRelease(
			Effect.sync(() => {
				const emit = () =>
					Queue.offerUnsafe(queue, {
						width: element.clientWidth,
						height: element.offsetHeight,
						scrollTop: element.scrollTop,
					})
				const observer = new ResizeObserver(emit)
				observer.observe(element)
				element.addEventListener("scroll", emit, { passive: true })
				return () => {
					observer.disconnect()
					element.removeEventListener("scroll", emit)
				}
			}),
			(cleanup) => Effect.sync(cleanup),
		).pipe(Effect.flatMap(() => Effect.never)),
	),
)

export type GridOptions<M> = Readonly<{
	entries: ReadonlyArray<MetricEntry>
	points: ReadonlyMap<string, ReadonlyArray<SparklinePoint>> | undefined
	isLoading: boolean
	isFailed: boolean
	query: URLSearchParams
	isDimmed: boolean
	viewport: GridViewport
	theme: ThemeColors
	onMeasured: (viewport: GridViewport) => M
	onSparkline: M
}>

const SparklineChart = <M>(
	h: Html.H<M>,
	options: GridOptions<M>,
	entry: MetricEntry,
	values: ReadonlyArray<number>,
) => {
	const token =
		validateCssColor(METRIC_TYPE_COLORS.get(entry.metricType) ?? "var(--chart-1)") ?? "var(--chart-1)"
	return h.div.class("h-full w-full").children(
		Sparkline(h, {
			chartId: `local-metric-spark-${entry.metricName} ${entry.metricType}`,
			values,
			color: resolveColor(options.theme, token),
			className: "h-full w-full",
			revision: 0,
			curve: "monotone",
			fillOpacity: [0.35, 0],
			onMessage: () => options.onSparkline,
		}),
	)
}

const Footer = <M>(h: Html.H<M>, entry: MetricEntry, services: string) => {
	const unit = humanizeUnit(entry.metricUnit, entry.metricName)
	const [only] = entry.serviceNames
	return HStack(h, {
		gap: "2",
		justify: "between",
		className: cn("w-full", typographyClass({ size: "3xs", tone: "muted" })),
	}).children(
		entry.serviceNames.length === 1 && only !== undefined
			? ServiceLabel(h, { serviceName: only, dot: "sm" })
			: Typography(h, { truncate: true, className: "min-w-0" }).children(services),
		HStack(h, { gap: "1.5", align: "center", as: "span", className: "shrink-0" }).children(
			unit !== "" && Badge(h, { variant: "outline", size: "xs", mono: true }).children(unit),
			isCounter(entry) ? "rate" : "avg",
		),
	)
}

const PreviewCard = <M>(h: Html.H<M>, options: GridOptions<M>, entry: MetricEntry) => {
	const values = previewValues(entry, options.points?.get(entry.metricName) ?? [])
	const services =
		entry.serviceNames.length === 1
			? (entry.serviceNames[0] ?? "")
			: `${entry.serviceNames.length} services`
	const status = options.isLoading
		? "Loading…"
		: options.isFailed
			? "Preview unavailable"
			: "One datapoint so far"
	return SelectableRow(h, {
		isSelected: false,
		href: hrefFor(`/metrics/${encodeURIComponent(entry.metricName)}`, options.query),
		className:
			"group flex h-[124px] flex-col gap-2 rounded-md border bg-card p-3 text-left hover:border-primary-a4 hover:bg-surface-sunken active:border-primary-a4 active:bg-surface-sunken focus-visible:outline-2 focus-visible:outline-ring",
	})
		.attr("aria-label", `${entry.metricName}, ${entry.metricType} metric from ${services}`)
		.children(
			HStack(h, { gap: "2", align: "start", justify: "between", className: "w-full" }).children(
				TruncatedText(h, {
					text: entry.metricName,
					mono: true,
					className: typographyClass({ size: "xs", weight: "medium" }),
				}),
				MetricTypeBadge(h, entry.metricType),
			),
			h.div.attrs({ "aria-hidden": "true", class: "h-12 w-full" }).children(
				values.length >= 2
					? SparklineChart(h, options, entry, sparklineValues(values))
					: HStack(h, {
							className: cn("h-full", typographyClass({ size: "3xs", tone: "muted" })),
						}).children(status),
			),
			Footer(h, entry, services),
		)
}

/** Up to 500 cards in rows of the measured column count; only the rows near the viewport are drawn. */
export const MetricGrid = <M>(h: Html.H<M>, options: GridOptions<M>) => {
	const columns = columnsFor(options.viewport.width)
	const rowCount = ceil(Num.divideUnsafe(options.entries.length, columns))
	return h.div
		.class(cn("h-full overflow-auto", refreshingClass(options.isDimmed)))
		.onMount(MeasureMetricsGrid().pipe(Mount.map(options.onMeasured)))
		.children(
			h.div
				.attrs({
					class: "relative m-4",
					style: styleText({ height: `${Num.multiply(rowCount, CARD_ROW_HEIGHT)}px` }),
				})
				.children(
					Arr.map(visibleRows(rowCount, options.viewport), (index) =>
						h.div
							.key(`row-${index}`)
							.attrs({
								class: "absolute inset-x-0 grid gap-3",
								style: styleText({
									transform: `translateY(${Num.multiply(index, CARD_ROW_HEIGHT)}px)`,
									"grid-template-columns": `repeat(${columns}, minmax(0, 1fr))`,
								}),
							})
							.children(
								Arr.map(
									options.entries.slice(
										Num.multiply(index, columns),
										Num.sum(Num.multiply(index, columns), columns),
									),
									(entry) => PreviewCard(h, options, entry),
								),
							),
					),
				),
		)
}
