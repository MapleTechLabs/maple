import { VStack } from "@maple/views/kit/Stack"
import { formatWarehouseDateTime } from "@maple/query-client"
import { refreshingClass } from "@maple/ui/lib/refreshing"
import { cn } from "@maple/ui/lib/utils"
import { errorRate } from "@maple/web-data/lib/tool-analytics"
import { Number as Num, Option, Array as Arr, Record as Rec, Order, String as Str } from "effect"
import * as Chart from "@maple/views/charts/chart"
import { SeriesLegend } from "../../../kit/SeriesLegend"
import { ToolPlot } from "../../../kit/ToolPlot"
import type { ThemeColors } from "@maple/views/charts/theme-colors"
import type { ToolSeriesPoint } from "../../../kit/tools/model"
import type { ToolPlotInputs } from "../../../kit/tools/plot"
import { ToolMessage as Message } from "./messages"
import type { Html } from "effect/ui/html"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { ChartEmpty, ChartError, ChartLoading } from "@maple/views/kit/ChartState"
import { PanelHeader } from "@maple/views/kit/Panel"

type H = Html.H<Message>

const PLOT_HEIGHT = 160
const CHART_EMPTY_MESSAGE = "No data for this metric in this window"

type CellSpec = Readonly<{
	id: string
	title: string
	series: ToolPlotInputs["series"]
	format: ToolPlotInputs["format"]
}>

const CELLS: ReadonlyArray<CellSpec> = [
	{
		id: "calls",
		title: "Tool calls",
		series: [{ key: "calls", label: "Calls", token: "--primary" }],
		format: "number",
	},
	{
		id: "error-rate",
		title: "Error rate",
		series: [{ key: "errorRate", label: "Error rate", token: "--color-severity-error" }],
		format: "errorRate",
	},
	{
		id: "duration",
		title: "Duration",
		series: [
			{ key: "p50", label: "P50", token: "--muted-foreground" },
			{ key: "p90", label: "P90", token: "--primary" },
			{ key: "p95", label: "P95", token: "--color-severity-error" },
		],
		format: "durationNs",
	},
	{
		id: "calls-per-session",
		title: "Calls per session",
		series: [{ key: "callsPerSession", label: "Calls per session", token: "--chart-2" }],
		format: "oneDecimal",
	},
]

/** The tokens the grid reads off the theme. */
export const GRID_TOKENS = [
	"--primary",
	"--color-severity-error",
	"--muted-foreground",
	"--chart-2",
	"--border",
	"--background",
]

const rowsOf = (series: ReadonlyArray<ToolSeriesPoint>) =>
	Arr.map(
		Arr.sort(
			series,
			Order.mapInput(Order.Number, (point: (typeof series)[number]) => point.bucket),
		),
		(bucket) => ({
			bucket: formatWarehouseDateTime(bucket.bucket),
			calls: bucket.calls,
			errorRate: errorRate(bucket),
			p50: bucket.p50,
			p90: bucket.p90,
			p95: bucket.p95,
			callsPerSession: bucket.sessions > 0 ? Num.divideUnsafe(bucket.calls, bucket.sessions) : 0,
		}),
	)

/** Where the series read stands, so no answer yet never reads as no data. */
type SeriesRead = Readonly<{ isLoading: boolean; failure: LoadFailure | undefined }>

const cell = (
	h: H,
	spec: CellSpec,
	rows: ReturnType<typeof rowsOf>,
	charts: Readonly<Record<string, Chart.Model>>,
	theme: ThemeColors,
	timeZone: string,
	read: SeriesRead,
) => {
	const chartId = `agent-tool-${spec.id}`
	return VStack(h, {
		as: "section",
		shrink: true,
		className:
			"gap-3.5 border-b border-border px-(--page-gutter) py-5 @min-[900px]/page:[&:nth-child(odd)]:border-r",
	}).children(
		PanelHeader(h, {
			title: spec.title,
			action:
				spec.series.length > 1
					? SeriesLegend(h, {
							items: Arr.map(spec.series, (entry) => ({
								key: entry.key,
								label: entry.label,
								color: `var(${entry.token})`,
							})),
						})
					: undefined,
			divided: false,
			className: cn("px-3 pt-2.5", "px-0 pt-0"),
		}),
		read.isLoading
			? ChartLoading(h, { variant: "line", height: PLOT_HEIGHT })
			: read.failure !== undefined && rows.length === 0
				? ChartError(h, {
						height: PLOT_HEIGHT,
						failure: read.failure,
						title: `Couldn't load ${Str.toLowerCase(spec.title)}`,
						onRetry: Message.ClickedReload(),
					})
				: rows.length === 0
					? ChartEmpty(h, { height: PLOT_HEIGHT }, [CHART_EMPTY_MESSAGE])
					: ToolPlot(h, {
							chartId,
							ariaLabel: spec.title,
							height: PLOT_HEIGHT,
							rows,
							series: spec.series,
							format: spec.format,
							tickCount: 3,
							marginTop: 6,
							theme,
							timeZone,
							model: Option.getOrElse(Rec.get(charts, chartId), () => Chart.init()),
							onMessage: (message) => Message.GotChartMessage({ chartId, message }),
						}),
	)
}

export const DetailCharts = (
	h: H,
	options: Readonly<{
		series: ReadonlyArray<ToolSeriesPoint>
		charts: Readonly<Record<string, Chart.Model>>
		theme: ThemeColors
		timeZone: string
		isWaiting: boolean
		read: SeriesRead
	}>,
) => {
	const rows = rowsOf(options.series)
	return h.div
		.class(cn("grid @min-[900px]/page:grid-cols-2", refreshingClass(options.isWaiting)))
		.attr("aria-busy", options.isWaiting ? "true" : undefined)
		.children(
			Arr.map(CELLS, (spec) =>
				cell(h, spec, rows, options.charts, options.theme, options.timeZone, options.read),
			),
		)
}
