// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The host detail's rail and metrics panel (Effect UI), as `page/infra/hosts/detail/view-panels`. */
import { Mount } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { countLabel } from "@maple/ui/lib/format"
import { cn } from "@maple/ui/lib/utils"
import type { ChartRuntime } from "@maple/views/charts/chart-runtime"
import type * as Chart from "@maple/views/kit/charts/Chart"
import type { ThemeColors } from "@maple/views/kit/charts/ChartEnv"
import { INFRA_METRIC_CHART_HEIGHT, MetricChart } from "@maple/views/kit/charts/InfraMetricChart"
import {
	LINKED_CURSOR_STYLE,
	LINKED_ZOOM_CLASS,
	type LinkedCursorMessage,
	MountLinkedZoom,
} from "@maple/views/kit/charts/LinkedCursor"
import { ChartError, ChartLoading, ChartPlotArea } from "@maple/views/kit/ChartState"
import { DetailRailMetaRow } from "@maple/views/kit/DetailRail"
import { Panel, PanelHeader } from "@maple/views/kit/Panel"
import { Typography } from "@maple/views/kit/Typography"
import { styleText } from "@maple/views/kit/style-text"
import { ANY_SERIES, type ChartAbsolute } from "@maple/views/lib/infra-chart-units"
import { Array as Arr, Record as Rec } from "effect"
import { AsyncResult } from "effect/reactivity"
import { HostSeriesSummary, type SeriesRead } from "../../../kit/InfraCharts"
import { AttributeSection, ResourceAttributesCard } from "../../../kit/InfraDetailParts"
import { RelativeTime } from "../../../kit/RelativeTime"
import type { HostMetric, HostSummary } from "../../../queries/infra"

/** The rail's attribute groups, each value copyable. */
export const HostMetadataPanel = <M>(
	h: Html.H<M>,
	summary: NonNullable<HostSummary>,
	nowMs: number,
	timeZone: string,
) => {
	const row = (label: string, value: string) => DetailRailMetaRow(h, { label, value, copyable: true })
	const timeRow = (label: string, value: string) =>
		DetailRailMetaRow(h, {
			label,
			value,
			copyValue: value,
			display: RelativeTime(h, { value, nowMs, timeZone }),
		})
	return ResourceAttributesCard(h).children(
		h.div
			.class("divide-y divide-border-subtle")
			.children(
				AttributeSection(h, "Identity", [row("host.name", summary.hostName)]),
				AttributeSection(h, "Platform", [
					row("os.type", summary.osType),
					row("host.arch", summary.hostArch),
				]),
				AttributeSection(h, "Cloud", [
					row("cloud.provider", summary.cloudProvider),
					row("cloud.region", summary.cloudRegion),
				]),
				AttributeSection(h, "Lifecycle", [
					timeRow("first seen", summary.firstSeen),
					timeRow("last seen", summary.lastSeen),
				]),
			),
	)
}

export const METRIC_STRIPS: ReadonlyArray<Readonly<{ metric: HostMetric; label: string; caption: string }>> =
	[
		{ metric: "cpu", label: "CPU", caption: "Per-mode utilization · stacked area" },
		{ metric: "memory", label: "Memory", caption: "Used / cached / free · stacked" },
		{ metric: "filesystem", label: "Filesystem", caption: "Mountpoint utilization" },
		{ metric: "network", label: "Network", caption: "Throughput in/out, all devices but loopback" },
		{ metric: "load15", label: "Load 15m", caption: "Linux load average" },
	]

const SERIES_LABELS = new Map<HostMetric, string>([
	["cpu", "CPU"],
	["memory", "Memory"],
	["filesystem", "Disk"],
	["network", "Network"],
	["load15", "Load (15m)"],
])

/**
 * What a strip's shares are of: the host's cores, its memory, each mount's size. None when the host
 * did not send it, so the strip reads percents alone rather than a guessed figure.
 */
export const stripAbsolute = (
	metric: HostMetric,
	summary: HostSummary | null,
	totals: Readonly<Record<string, number>> | undefined,
): ChartAbsolute | undefined => {
	const any = (total: number | undefined): Record<string, number> | undefined =>
		total !== undefined && total > 0 ? { [ANY_SERIES]: total } : undefined
	const of = (unit: ChartAbsolute["unit"], byName: Record<string, number> | undefined) =>
		byName === undefined || Rec.isEmptyRecord(byName) ? undefined : { unit, totals: byName }
	switch (metric) {
		case "cpu":
			return of("cores", any(summary?.cpuCores))
		case "memory":
			return of("bytes", any(summary?.memoryTotalBytes))
		case "filesystem":
			return of("bytes", totals)
		case "network":
		case "load15":
			return undefined
	}
}

export type MetricsPanelInputs<M> = Readonly<{
	series: Readonly<Record<HostMetric, SeriesRead>>
	/** The host's summary, for the strips' totals (cores, memory); null until it loads. */
	summary: HostSummary | null
	charts: Readonly<Record<string, Chart.Model>>
	initChart: Chart.Model
	theme: ThemeColors | null
	runtime: ChartRuntime
	timeZone: string
	onChart: (metric: HostMetric, message: Chart.Message) => M
	onLinkedCursor: (message: LinkedCursorMessage) => M
}>

const StripChart = <M>(h: Html.H<M>, inputs: MetricsPanelInputs<M>, metric: HostMetric) => {
	const theme = inputs.theme
	return AsyncResult.matchWithError(inputs.series[metric], {
		onInitial: () => ChartLoading(h, { variant: "area" }),
		onDefect: () => ChartLoading(h, { variant: "area" }),
		onError: (failure) => ChartError(h).children(failure.message),
		onSuccess: ({ value: series, waiting }) =>
			theme === null || inputs.runtime._tag === "Loading"
				? ChartLoading(h, { variant: "area" })
				: MetricChart(h, {
						model: inputs.charts[metric] ?? inputs.initChart,
						onMessage: (message) => inputs.onChart(metric, message),
						chartId: `host-${metric}`,
						rows: series.rows,
						unit: series.unit,
						seriesLabel: SERIES_LABELS.get(metric),
						absolute: stripAbsolute(metric, inputs.summary, series.totals),
						stacked: metric === "cpu" || metric === "memory",
						showThreshold: metric === "cpu" || metric === "memory",
						linkedChartId: `host-${metric}`,
						header: HostSeriesSummary(h),
						isWaiting: waiting,
						plotAreaHeight: INFRA_METRIC_CHART_HEIGHT,
						theme,
						timeZone: inputs.timeZone,
					}),
	})
}

const MetricStrip = <M>(h: Html.H<M>, inputs: MetricsPanelInputs<M>, strip: (typeof METRIC_STRIPS)[number]) =>
	h.section
		.key(strip.metric)
		.attrs({ class: "grid grid-cols-1 gap-0 border-t first:border-t-0 lg:grid-cols-[160px_1fr]" })
		.children(
			h.div
				.class("border-b px-1 py-3 lg:border-b-0 lg:border-r lg:py-5")
				.children(
					Typography(h, { size: "xs", tone: "foreground", weight: "medium", as: "div" }).children(
						strip.label,
					),
					h.div
						.class("mt-1 text-2xs leading-relaxed text-muted-foreground")
						.children(strip.caption),
				),
			h.div
				.class("lg:pl-4")
				.children(
					ChartPlotArea(h, INFRA_METRIC_CHART_HEIGHT).children(StripChart(h, inputs, strip.metric)),
				),
		)

/** The Metrics panel: one strip per host metric, under one linked hover cursor. */
export const MetricsPanel = <M>(h: Html.H<M>, inputs: MetricsPanelInputs<M>) =>
	Panel(h, { className: "overflow-visible" }).children(
		PanelHeader(h, {
			title: "Metrics",
			action: Typography(h, { size: "xs", tone: "muted", numeric: true }).children(
				countLabel(METRIC_STRIPS.length, "signal"),
			),
		}),
		h.div
			.attrs({ class: cn("px-4", LINKED_ZOOM_CLASS), style: styleText(LINKED_CURSOR_STYLE) })
			.onMount(MountLinkedZoom({ timeZone: inputs.timeZone }).pipe(Mount.map(inputs.onLinkedCursor)))
			.children(Arr.map(METRIC_STRIPS, (strip) => MetricStrip(h, inputs, strip))),
	)
