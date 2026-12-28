/** The Local metric detail page's header row and body: the chart section and the per-service breakdown. */
import type { Html } from "effect/ui/html"
import { countLabel, EMPTY_VALUE, formatNumber, formatValueByUnit, pluralize } from "@maple/ui/lib/format"
import type { ThemeColors } from "@maple/views/kit/charts/ChartEnv"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Badge } from "@maple/views/kit/Display"
import { Button } from "@maple/views/kit/Button"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Heading } from "@maple/views/kit/Heading"
import { Icon } from "@maple/views/kit/Icon"
import { MetricTypeBadge } from "@maple/views/kit/MetricType"
import { ServiceLabel } from "@maple/views/kit/ServiceLabel"
import { Spinner } from "@maple/views/kit/Spinner"
import { HStack } from "@maple/views/kit/Stack"
import {
	NumericTableCell,
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@maple/views/kit/Table"
import { Timestamp } from "@maple/views/kit/Timestamp"
import { TruncatedText } from "@maple/views/kit/TruncatedText"
import { Typography } from "@maple/views/kit/Typography"
import { chartUnitFromOtel } from "@maple/views/lib/otel-units"
import { Number as Num, Array as Arr, Option } from "effect"
import { AsyncResult } from "effect/reactivity"
import { parseClickHouseDateTime } from "../../lib/time"
import { humanizeUnit, isCounter } from "../../lib/units"
import type { ResolvedWindow } from "../../data/window"
import { SeriesChart } from "../../kit/SeriesChart"
import { RefreshButton, TimeRangeSelect } from "../../kit/Toolbar"
import type { MetricEntry } from "../metrics/catalog"
import { chartOf, type LocalMetricDetailModel, LocalMetricDetailMessage } from "./def"
import { BREAKDOWN_LIMIT, type BreakdownRow, type SeriesPoint } from "./fetch"

type H = Html.H<LocalMetricDetailMessage>
type Read<A> = AsyncResult.AsyncResult<A, LoadFailure>

export const awaitingFirst = (result: AsyncResult.AsyncResult<unknown, unknown>) =>
	AsyncResult.isInitial(result) || (result.waiting && Option.isNone(AsyncResult.value(result)))

/** A read's failure while it holds no data. */
export const failureOf = <A>(result: Read<A>) =>
	AsyncResult.isFailure(result) && Option.isNone(AsyncResult.value(result))
		? Option.some(Option.getOrElse(AsyncResult.error(result), () => toLoadFailure(result.cause)))
		: Option.none()

export const DetailHeader = (
	h: H,
	model: LocalMetricDetailModel,
	options: Readonly<{
		metricName: string
		entry: MetricEntry | null
		backLabel: string
		range: string
		hasNewData: boolean
	}>,
) => {
	const { entry } = options
	const unitLabel = entry === null ? "" : humanizeUnit(entry.metricUnit, entry.metricName)
	return HStack(h, {
		align: "center",
		wrap: true,
		className: "shrink-0 gap-x-3 gap-y-2 border-b px-4 py-2",
	}).children(
		Button(h, { variant: "ghost", size: "sm", className: "gap-1.5" }, [
			Icon(h, "ArrowLeftIcon"),
			options.backLabel,
		]).on("click", LocalMetricDetailMessage.ClickedBack()),
		TruncatedText(h, { text: options.metricName, mono: true, className: "text-xs" }),
		entry !== null && MetricTypeBadge(h, entry.metricType),
		unitLabel !== "" &&
			Badge(h, { variant: "outline", size: "xs", mono: true })
				.attr("title", entry?.metricUnit)
				.children(unitLabel),
		HStack(h, { gap: "2", align: "center", className: "ml-auto" }).children(
			RefreshButton(h, {
				isSpinning: model.isReloading,
				hasNewData: options.hasNewData,
				onRefresh: LocalMetricDetailMessage.ClickedRefresh(),
			}),
			TimeRangeSelect(h, options.range, (range) => LocalMetricDetailMessage.ChangedRange({ range })),
		),
	)
}

const Relative = (h: H, value: string, nowMs: number, timeZone: string) => {
	const ms = parseClickHouseDateTime(value)
	return ms === null ? "-" : Timestamp(h, { value: ms, format: "relative", nowMs, timeZone })
}

export type BodyInputs = Readonly<{
	entry: MetricEntry
	window: ResolvedWindow
	timeseries: Read<ReadonlyArray<SeriesPoint>>
	breakdown: Read<ReadonlyArray<BreakdownRow>>
	theme: ThemeColors | null
	clockMs: number
	timeZone: string
}>

const ChartSection = (h: H, model: LocalMetricDetailModel, inputs: BodyInputs) => {
	const { entry } = inputs
	const counter = isCounter(entry)
	const unitLabel = humanizeUnit(entry.metricUnit, entry.metricName)
	const chartUnit = counter ? undefined : chartUnitFromOtel(entry.metricUnit, entry.metricName)
	const title = counter
		? `Rate (${unitLabel ? `${unitLabel} ` : ""}per second)`
		: `Average value${unitLabel ? ` (${unitLabel})` : ""}`
	const failure = failureOf(inputs.timeseries)
	return h.section.class("space-y-2").children(
		HStack(h, { gap: "2", align: "baseline", justify: "between", wrap: true }).children(
			Heading(h, { level: 3, variant: "subsection" }).children(title, " ", "by service"),
			Typography(h, { size: "xs", tone: "muted" }).children(
				countLabel(entry.serviceNames.length, "service"),
				" · ",
				formatNumber(entry.dataPointCount),
				" ",
				pluralize(entry.dataPointCount, "datapoint"),
				" · last seen",
				" ",
				Relative(
					h,
					entry.lastSeen,
					Num.ReducerMax.combine(inputs.window.nowMs, inputs.clockMs),
					inputs.timeZone,
				),
			),
		),
		Option.isSome(failure)
			? ErrorState(h, {
					failure: failure.value,
					title: "Couldn't load timeseries",
					onRetry: LocalMetricDetailMessage.ClickedRefresh(),
				})
			: SeriesChart(h, {
					ariaLabel: `${title} by service`,
					chartId: "local-metric-detail",
					points: Option.getOrUndefined(AsyncResult.value(inputs.timeseries)),
					window: chartOf(inputs.window, entry),
					fill: counter ? "zero" : "sparse",
					isPending: awaitingFirst(inputs.timeseries),
					heightClassName: "h-64",
					...Option.match(Option.fromUndefinedOr(chartUnit), {
						onNone: () => undefined,
						onSome: (chartUnit) => ({ unit: chartUnit }),
					}),
					fitYAxisToData: !counter,
					chart: model.chart,
					onChartMessage: (message) => LocalMetricDetailMessage.GotChartMessage({ message }),
					theme: inputs.theme,
					nowMs: inputs.window.nowMs,
				}),
	)
}

const BreakdownTableRow = (h: H, row: BreakdownRow, chartUnit: string | undefined, showSum: boolean) =>
	TableRow(h).children(
		TableCell(h, "text-xs").children(
			row.name ? ServiceLabel(h, { serviceName: row.name, dot: "sm", truncate: "none" }) : EMPTY_VALUE,
		),
		NumericTableCell(h).children(formatValueByUnit(row.avgValue, chartUnit)),
		showSum && NumericTableCell(h).children(formatValueByUnit(row.sumValue, chartUnit)),
		NumericTableCell(h).children(row.count.toLocaleString()),
	)

const BreakdownSection = (h: H, inputs: BodyInputs) => {
	const { entry } = inputs
	const counter = isCounter(entry)
	const chartUnit = counter ? undefined : chartUnitFromOtel(entry.metricUnit, entry.metricName)
	// A total of cumulative counter readings means nothing; histograms' sums do.
	const showSum = entry.metricType === "histogram" || entry.metricType === "exponential_histogram"
	const failure = failureOf(inputs.breakdown)
	const body = () => {
		if (awaitingFirst(inputs.breakdown))
			return HStack(h, {
				align: "center",
				justify: "center",
				className: "h-24 rounded-md border",
			}).children(Spinner(h))
		if (Option.isSome(failure))
			return ErrorState(h, {
				failure: failure.value,
				title: "Couldn't load breakdown",
				onRetry: LocalMetricDetailMessage.ClickedRefresh(),
			})
		const rows = Option.getOrElse(AsyncResult.value(inputs.breakdown), () => [])
		return h.div
			.class("rounded-md border")
			.children(
				Table(h).children(
					TableHeader(h).children(
						TableRow(h).children(
							TableHead(h, ["Service"]),
							TableHead(h, [counter ? "Avg reading" : "Avg"], "text-right"),
							showSum && TableHead(h, ["Sum"], "text-right"),
							TableHead(h, ["Datapoints"], "text-right"),
						),
					),
					TableBody(h).children(
						Arr.map(rows, (row) => BreakdownTableRow(h, row, chartUnit, showSum)),
					),
				),
				entry.serviceNames.length > rows.length &&
					rows.length >= BREAKDOWN_LIMIT &&
					Typography(h, { as: "p", size: "xs", tone: "muted", className: "border-t p-2" }).children(
						`Only the first ${BREAKDOWN_LIMIT} services are shown.`,
					),
			)
	}
	return h.section
		.class("space-y-2")
		.children(Heading(h, { level: 3, variant: "subsection" }).children("Breakdown by service"), body())
}

/** The loaded metric: description, chart and breakdown. */
export const DetailBody = (h: H, model: LocalMetricDetailModel, inputs: BodyInputs) =>
	h.div
		.class("space-y-6 p-4")
		.children(
			inputs.entry.metricDescription !== "" &&
				Typography(h, { as: "p", size: "sm", tone: "muted" }).children(
					inputs.entry.metricDescription,
				),
			ChartSection(h, model, inputs),
			BreakdownSection(h, inputs),
		)
