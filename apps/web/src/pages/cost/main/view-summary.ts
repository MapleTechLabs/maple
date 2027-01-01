/** The Cost page's figures row and its daily chart. */
import type { CostSourceSummary, CostTimeseriesResponse, CostTotalsResponse } from "@maple/domain/http"
import { currencyUnit, EMPTY_VALUE, pluralize } from "@maple/ui/lib/format"
import type { SeriesMark } from "@maple/views/charts/timeseries-legend"
import { resolveColor } from "@maple/views/charts/theme-colors"
import { AreaChart } from "@maple/views/kit/charts/AreaChart"
import { BarChart } from "@maple/views/kit/charts/BarChart"
import { ChartEmpty, ChartLoading } from "@maple/views/kit/ChartState"
import { Delta } from "@maple/views/kit/Delta"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { PanelChartBody } from "@maple/views/kit/Panel"
import { SegmentedSelect } from "@maple/views/kit/SegmentedSelect"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { TextLink } from "@maple/views/kit/TextLink"
import { styleText } from "@maple/views/kit/style-text"
import { Number as Num, Array as Arr, Option, Record as Rec } from "effect"
import { ChartCard } from "../../../kit/ChartCard"
import { StatRail, StatRailItem, StatRailLoading } from "../../../kit/StatRail"
import {
	averageDailyCost,
	chartRows,
	type CostGroupBy,
	cumulativeChartRows,
	DIMENSIONS,
	formatDay,
	formatMoney,
	formatMoneyChange,
	groupByOf,
	isEmptySeries,
	type PreviousPeriod,
	previousPeriodOf,
	seriesLabels,
	seriesShares,
} from "../shared/derive"
import { AppRoute, hrefOf } from "../../../route"
import { keyMark } from "../shared/marks"
import { chartModeOf, failureOf, valueOf } from "./def"
import { CostMessage as Msg } from "./messages"
import type { CostView, H } from "./view-state"

const daysText = (days: number): string => `${days} ${pluralize(days, "day")}`

const Note = (h: H) => Typography(h, { size: "xs", tone: "muted", as: "p" })

/** The days still open to a restatement, which the figures cannot say. */
const EstimatedNote = (h: H, days: number) =>
	Note(h).children(
		days === 1
			? "The last day is not final yet. The provider can still restate it."
			: `The last ${days} days are not final yet. The provider can still restate them.`,
	)

/** The API reads one currency at a time: the others are named, never added in, each a link to it. */
const CurrencyNote = (h: H, v: CostView, shown: string, others: ReadonlyArray<string>) =>
	Note(h).children(
		`Showing ${shown}. This window also has cost in ${Arr.join(others, ", ")}, which is not added in.`,
		Arr.flatMap(others, (currency) => [
			" ",
			TextLink(h, {
				href: hrefOf(AppRoute.Cost({ search: { ...v.search, currency } })),
				size: "xs",
				isUnderlined: true,
			}).children(`Show ${currency}`),
		]),
	)

/** Whether the period before the window is synced, so a change against it means something. */
export const previousOf = (v: CostView, totals: CostTotalsResponse): PreviousPeriod =>
	previousPeriodOf(v.sources, v.window, totals.days, v.search)

const Figures = (h: H, v: CostView, totals: CostTotalsResponse) => {
	const previous = previousOf(v, totals)
	const previousSynced = previous === "synced"
	const currency = totals.currency
	const change = Num.subtract(totals.cost, totals.previousCost)
	// A currency picked in the URL can be one this window has no cost in: the others still lead out.
	const others = Arr.filter(totals.currencies, (other) => other !== currency)
	return VStack(h, { gap: "2" }).children(
		StatRail(h, { columns: 3 }).children(
			StatRailItem(h, {
				eyebrow: "Cost",
				value: formatMoney(totals.cost, currency),
				subline: `Over ${daysText(totals.days)}`,
				compact: true,
			}),
			StatRailItem(h, {
				eyebrow: "Change",
				// A period still being backfilled reads as cheaper than it was: no change is shown against it.
				value: previousSynced ? formatMoneyChange(change, currency) : EMPTY_VALUE,
				subline: !previousSynced
					? previous === "syncing"
						? `The ${daysText(totals.days)} before are still syncing`
						: `The ${daysText(totals.days)} before start earlier than the history read`
					: totals.previousCost > 0
						? HStack(h, { gap: "1.5", as: "span", inline: true }).children(
								// Rising cost is not good news: the delta reads it as the worse direction.
								Delta(h, {
									current: totals.cost,
									previous: totals.previousCost,
									invert: true,
								}),
								`against the ${daysText(totals.days)} before`,
							)
						: `No cost in the ${daysText(totals.days)} before`,
				compact: true,
			}),
			StatRailItem(h, {
				eyebrow: "Average per day",
				value: formatMoney(
					totals.days > 0 ? Num.divideUnsafe(totals.cost, totals.days) : 0,
					currency,
				),
				subline: "Per UTC day",
				compact: true,
			}),
		),
		(totals.estimatedDays > 0 || others.length > 0) &&
			VStack(h, { gap: "0.5" }).children(
				totals.estimatedDays > 0 && EstimatedNote(h, totals.estimatedDays),
				others.length > 0 && CurrencyNote(h, v, currency, others),
			),
	)
}

/** The row of figures: cost in the window, the change against the period before, the daily average. */
export const FiguresRow = (h: H, v: CostView) => {
	const totals = valueOf(v.totals)
	const failure = failureOf(v.totals)
	return totals !== null
		? Figures(h, v, totals)
		: failure !== null
			? ErrorState(h, { failure, title: "Couldn't load cost totals", onRetry: Msg.ClickedRetry() })
			: StatRailLoading(h, 3, 3)
}

const CHART_ID = "cost-daily-chart"
const CUMULATIVE_CHART_ID = "cost-cumulative-chart"
/** The plot and its legend above it. */
const CHART_HEIGHT = 312

const CHART_MODE_OPTIONS = [
	{ value: "daily", label: "Daily" },
	{ value: "cumulative", label: "Cumulative" },
] as const

/** Each series' mark in the legend, by the name it plots under. */
const marksOf = (
	response: CostTimeseriesResponse,
	dimension: CostGroupBy,
	sources: ReadonlyArray<CostSourceSummary>,
): Readonly<Record<string, SeriesMark>> => {
	const labels = seriesLabels(dimension, response.series, sources)
	return Rec.fromEntries(
		Arr.flatMap(response.series, (series, index) => {
			const mark = series.other ? null : keyMark(dimension, series.key, sources)
			const label = labels[index]
			return mark === null || label === undefined ? [] : [[label, mark] as const]
		}),
	)
}

/** Under the title: the unit of the bars, and what the lighter ones mean. */
const descriptionOf = (v: CostView): string => {
	const totals = valueOf(v.totals)
	const response = valueOf(v.timeseries)
	const isCumulative = chartModeOf(v.search) === "cumulative"
	const unit =
		totals === null || totals.currency === ""
			? isCumulative
				? "Running total per UTC day."
				: "Per UTC day."
			: isCumulative
				? `Running ${totals.currency} total per UTC day.`
				: `${totals.currency} per UTC day.`
	const estimatedFrom = response?.estimatedFrom ?? null
	return estimatedFrom === null
		? unit
		: isCumulative
			? `${unit} Dashed tail from ${formatDay(estimatedFrom)} is not final yet.`
			: `${unit} Lighter bars from ${formatDay(estimatedFrom)} are not final yet.`
}

const Plot = (h: H, v: CostView, response: CostTimeseriesResponse, title: string) => {
	const isCumulative = chartModeOf(v.search) === "cumulative"
	if (v.theme === null)
		return ChartLoading(h, { variant: isCumulative ? "area" : "bar", height: CHART_HEIGHT })
	const dimension = groupByOf(v.search)
	const marks = marksOf(response, dimension, v.sources)
	const shares = seriesShares(response, dimension, v.sources)
	const dailyAvg = averageDailyCost(response)
	const theme = v.theme
	const avgThreshold = Option.map(Option.fromUndefinedOr(dailyAvg), (average) => ({
		thresholds: [
			{
				value: average,
				color: resolveColor(theme, "--muted-foreground"),
				label: `Avg ${formatMoney(average, response.currency)}/d`,
			},
		],
		logScale: false,
		softMin: null,
		softMax: null,
		fitYAxisToData: false,
	}))
	return h.div.attrs({ class: "w-full", style: styleText({ height: `${CHART_HEIGHT}px` }) }).children(
		isCumulative
			? AreaChart(h, {
					model: v.model.chart,
					onMessage: (message) => Msg.GotChartMessage({ message }),
					chartId: CUMULATIVE_CHART_ID,
					ariaLabel: title,
					data: cumulativeChartRows(response, dimension, v.sources),
					seriesMarks: marks,
					seriesSecondary: shares,
					theme: v.theme,
					unit: currencyUnit(response.currency),
					timeZone: "UTC",
					nowMs: v.nowMs,
					mark: "area",
					stacked: true,
					curveType: "monotone",
					showPoints: response.days.length === 1,
					legend: "top",
					legendClickAction: "isolate",
					partialBadge: "estimated",
				})
			: BarChart(h, {
					model: v.model.chart,
					onMessage: (message) => Msg.GotChartMessage({ message }),
					chartId: CHART_ID,
					ariaLabel: title,
					data: chartRows(response, dimension, v.sources),
					seriesMarks: marks,
					seriesSecondary: shares,
					theme: v.theme,
					unit: currencyUnit(response.currency),
					// Cost days are UTC calendar days, whatever the viewer's zone.
					timeZone: "UTC",
					nowMs: v.nowMs,
					stacked: true,
					legend: "top",
					legendClickAction: "isolate",
					partialBadge: "estimated",
					referenceAvg: dailyAvg,
					axis: Option.getOrUndefined(avgThreshold),
				}),
	)
}

/** Stacked bars (or running cumulative area) per UTC day, one series per key of the grouping. */
export const DailyChart = (h: H, v: CostView) => {
	const response = valueOf(v.timeseries)
	const failure = failureOf(v.timeseries)
	const isCumulative = chartModeOf(v.search) === "cumulative"
	const title = `${isCumulative ? "Cumulative" : "Daily"} cost by ${DIMENSIONS[groupByOf(v.search)].noun}`
	return ChartCard(
		h,
		{
			title,
			description: descriptionOf(v),
			legend: SegmentedSelect(h, {
				size: "sm",
				ariaLabel: "Cost chart view",
				value: chartModeOf(v.search),
				onChange: (mode) => Msg.PickedChartMode({ mode }),
				options: CHART_MODE_OPTIONS,
			}),
		},
		[
			PanelChartBody(h).children(
				response !== null
					? isEmptySeries(response)
						? ChartEmpty(h, { height: CHART_HEIGHT }, ["No cost in this window"])
						: Plot(h, v, response, title)
					: failure !== null
						? ErrorState(h, {
								failure,
								title: isCumulative
									? "Couldn't load cumulative cost"
									: "Couldn't load daily cost",
								onRetry: Msg.ClickedRetry(),
							})
						: ChartLoading(h, { variant: isCumulative ? "area" : "bar", height: CHART_HEIGHT }),
			),
		],
	)
}
