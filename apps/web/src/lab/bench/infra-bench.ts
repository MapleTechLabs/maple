// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Mount } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { INFRA_CHART_TOKENS } from "@maple/views/charts/infra-metric-series"
import { ChartLoading } from "@maple/views/kit/ChartState"
import { MetricChart, TitledHeader } from "@maple/views/kit/charts/InfraMetricChart"
import { LINKED_CURSOR_STYLE, MountLinkedCursor } from "@maple/views/kit/charts/LinkedCursor"
import { Panel } from "@maple/views/kit/Panel"
import { styleText } from "@maple/views/kit/style-text"
import { ANY_SERIES, type ChartAbsolute } from "@maple/views/lib/infra-chart-units"
import { Array as Arr } from "effect"
import { AsyncResult } from "effect/reactivity"
import { HostSeriesSummary, K8sChart, type SeriesRead } from "../../native/kit/InfraCharts"
import { BenchMessage, type BenchState, defineChartBench } from "./chart-bench"

// `/lab/bench/infra`: the host and k8s detail charts in one linked-cursor group, over synthetic rows.

const BUCKET_COUNT = 145
const BUCKET_MS = 60 * 1000
const END_TIME_MS = Date.UTC(2026, 6, 17, 18, 30)

/** A phase-shifted sine per series, every bucket. */
const makeRows = (seriesNames: ReadonlyArray<string>, scale: number, offset: number) =>
	Arr.flatten(
		Arr.makeBy(BUCKET_COUNT, (index) => {
			const bucket = new Date(END_TIME_MS - (BUCKET_COUNT - 1 - index) * BUCKET_MS).toISOString()
			const phase = (index / (BUCKET_COUNT - 1)) * Math.PI * 6
			return Arr.map(seriesNames, (attributeValue, s) => ({
				bucket,
				attributeValue,
				value: Math.max(0, (0.25 + 0.2 * Math.sin(phase + s * 1.3 + offset)) * scale),
			}))
		}),
	)

// Scaled so the three CPU states sum under 100%, as real shares do.
const HOST_CPU_ROWS = makeRows(["user", "system", "iowait"], 0.7, 0)
const HOST_LOAD_ROWS = makeRows(["value"], 8, 1.1)
const seriesOf = (rows: ReturnType<typeof makeRows>, unit: string): SeriesRead =>
	AsyncResult.success({ rows, unit })
const POD_CPU = seriesOf(makeRows(["api", "worker", "ingest"], 1, 2.2), "cores")
const POD_LIMIT = seriesOf(makeRows(["value"], 1, 3.3), "percent")
/** An 8-core host and a 2-core pod limit, so the share charts read cores beside their percents. */
const HOST_CORES: ChartAbsolute = { unit: "cores", totals: { [ANY_SERIES]: 8 } }
const POD_LIMIT_CORES: ChartAbsolute = { unit: "cores", totals: { [ANY_SERIES]: 2 } }

type H = Html.H<BenchMessage>

/** CPU stacks with the 80% rule, load is a line. */
const hostChart = (h: H, state: BenchState, metric: "cpu" | "load15", label: string, title: string) => {
	const theme = state.model.theme
	if (theme === null || !state.isReady) return ChartLoading(h, { variant: "area" })
	const isStacked = metric === "cpu"
	const chartId = `host-${metric}`
	// The same card surface as the k8s charts beside it.
	return Panel(h, { className: "p-4" }).children(
		MetricChart(h, {
			...state.chart(chartId),
			chartId,
			rows: metric === "cpu" ? HOST_CPU_ROWS : HOST_LOAD_ROWS,
			unit: metric === "cpu" ? "percent" : "load",
			seriesLabel: label,
			absolute: metric === "cpu" ? HOST_CORES : undefined,
			stacked: isStacked,
			showThreshold: isStacked,
			linkedChartId: chartId,
			header: TitledHeader(h, title, HostSeriesSummary(h)),
			theme,
			timeZone: state.props.timeZone,
		}),
	)
}

const podChart = (
	h: H,
	state: BenchState,
	chartId: string,
	series: SeriesRead,
	label: string,
	title: string,
	isStacked: boolean,
	absolute?: ChartAbsolute,
) =>
	K8sChart(h, {
		...state.chart(chartId),
		series,
		chartId,
		seriesLabel: label,
		absolute,
		title,
		stacked: isStacked,
		showThreshold: !isStacked,
		linkedChartId: chartId,
		theme: state.model.theme,
		runtime: state.model.runtime,
		timeZone: state.props.timeZone,
	})

export const lab = defineChartBench("Infra charts", {
	testId: "infra-chart-bench",
	tokens: INFRA_CHART_TOKENS,
	body: (h, state) =>
		h.div
			.attrs({ class: "grid grid-cols-1 gap-4 md:grid-cols-2", style: styleText(LINKED_CURSOR_STYLE) })
			.onMount(
				MountLinkedCursor({}).pipe(Mount.map((message) => BenchMessage.GotLinkedCursor({ message }))),
			)
			.children(
				hostChart(h, state, "cpu", "CPU", "CPU"),
				hostChart(h, state, "load15", "Load (15m)", "Load"),
				podChart(h, state, "pod-cpu_usage", POD_CPU, "CPU usage", "CPU by container", true),
				podChart(
					h,
					state,
					"pod-cpu_limit",
					POD_LIMIT,
					"CPU / limit",
					"CPU vs limit",
					false,
					POD_LIMIT_CORES,
				),
			),
})
