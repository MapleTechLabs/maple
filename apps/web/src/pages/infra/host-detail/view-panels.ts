/** The host detail's rail and metrics panel (Effect UI), as `page/infra/hosts/detail/view-panels`. */
import type { Html } from "effect/ui/html"
import type { ChartRuntime } from "@maple/views/charts/chart-runtime"
import { normalizeHostSeriesRows } from "@maple/views/charts/infra-metric-series"
import type { LoadFailure } from "@maple/views/data/load-failure"
import type * as Chart from "@maple/views/kit/charts/Chart"
import type { ThemeColors } from "@maple/views/kit/charts/ChartEnv"
import type { LinkedCursorMessage } from "@maple/views/kit/charts/LinkedCursor"
import { DetailRailMetaRow } from "@maple/views/kit/DetailRail"
import { VStack } from "@maple/views/kit/Stack"
import { ANY_SERIES, type ChartAbsolute } from "@maple/views/lib/infra-chart-units"
import { Array as Arr, Record as Rec } from "effect"
import { AsyncResult } from "effect/reactivity"
import type { SeriesRead } from "../../../kit/InfraCharts"
import {
	AttributeSection,
	ResourceAttributesCard,
	ResourceAttributesCardSkeleton,
} from "../../../kit/InfraDetailParts"
import { RelativeTime } from "../../../kit/RelativeTime"
import type { TimeSearch } from "../../../kit/view-tabs"
import type { HostMetric, HostSummary } from "../../../queries/infra"
import { AppRoute, hrefOf } from "../../../route"
import {
	createAlertHref,
	logsHrefForResource,
	metricExplorerHref,
	RailLinksGroup,
	tracesHrefForResource,
} from "../kit/DetailPivots"
import { failureOf, valueOf } from "../kit/results"
import { InfraNoDataGuide } from "../kit/InfraNoDataGuide"
import { StackedMetricsPanel } from "../kit/StackedMetricsPanel"

export type HostMetadataPanelInputs = Readonly<{
	hostName: string
	summary: AsyncResult.AsyncResult<HostSummary, LoadFailure>
	nowMs: number
	timeZone: string
	timeSearch: TimeSearch
}>

/** Cross-signal pivots, container link, and copyable host resource attributes. */
export const HostMetadataPanel = <M>(h: Html.H<M>, inputs: HostMetadataPanelInputs) => {
	const summary = valueOf(inputs.summary)
	const { timeSearch } = inputs
	const hostAttrs = [["host.name", inputs.hostName]] as const
	const explore = RailLinksGroup(h, "Explore", [
		{ label: "Host logs", href: logsHrefForResource(hostAttrs, timeSearch), icon: "FileIcon" },
		{ label: "Host traces", href: tracesHrefForResource(hostAttrs, timeSearch), icon: "PulseIcon" },
		{
			label: "Create alert",
			href: createAlertHref({
				title: `Load 15m on ${inputs.hostName}`,
				metricName: "system.cpu.load_average.15m",
				attributes: hostAttrs,
			}),
			icon: "BellIcon",
		},
	])
	const related = RailLinksGroup(h, "Related", [
		{
			label: "Containers on host",
			href: hrefOf(
				AppRoute.InfraContainers({ search: { ...timeSearch, hostNames: [inputs.hostName] } }),
			),
			icon: "BoxIcon",
		},
	])
	if (summary === null) {
		const isLoading = failureOf(inputs.summary) === null && !AsyncResult.isSuccess(inputs.summary)
		return VStack(h).children(explore, related, isLoading ? ResourceAttributesCardSkeleton(h) : null)
	}
	const row = (label: string, value: string) => DetailRailMetaRow(h, { label, value, copyable: true })
	const timeRow = (label: string, value: string) =>
		DetailRailMetaRow(h, {
			label,
			value,
			copyValue: value,
			display: RelativeTime(h, { value, nowMs: inputs.nowMs, timeZone: inputs.timeZone }),
		})
	return VStack(h).children(
		explore,
		related,
		ResourceAttributesCard(h).children(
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
		),
	)
}

export const METRIC_STRIPS: ReadonlyArray<
	Readonly<{
		metric: HostMetric
		label: string
		caption: string
		emptyHint: string
		metricName: string
		extraClauses?: ReadonlyArray<string> | undefined
		groupBy?: string | undefined
	}>
> = [
	{
		metric: "cpu",
		label: "CPU",
		caption: "Active utilization by mode · stacked",
		emptyHint: "Requires hostmetrics cpu scraper with system.cpu.utilization enabled",
		metricName: "system.cpu.utilization",
		extraClauses: ['attr.state != "idle"'],
		groupBy: "attr.state",
	},
	{
		metric: "memory",
		label: "Memory",
		caption: "Used / buffered / cached · stacked",
		emptyHint: "Requires hostmetrics memory scraper with system.memory.utilization enabled",
		metricName: "system.memory.utilization",
		groupBy: "attr.state",
	},
	{
		metric: "filesystem",
		label: "Filesystem",
		caption: "Mountpoint utilization",
		emptyHint: "Requires hostmetrics filesystem scraper with system.filesystem.utilization enabled",
		metricName: "system.filesystem.utilization",
		groupBy: "attr.mountpoint",
	},
	{
		metric: "network",
		label: "Network",
		caption: "Throughput in/out, all devices but loopback",
		emptyHint: "Requires hostmetrics network scraper (system.network.io, excluding loopback)",
		metricName: "system.network.io",
		extraClauses: ['attr.device != "lo"'],
		groupBy: "attr.direction",
	},
	{
		metric: "load15",
		label: "Load 15m",
		caption: "Linux load average",
		emptyHint: "Requires hostmetrics load scraper (system.cpu.load_average.15m)",
		metricName: "system.cpu.load_average.15m",
	},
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
	hostName: string
	timeSearch: TimeSearch
	series: Readonly<Record<HostMetric, SeriesRead>>
	/** The host's summary, for the strips' totals (cores, memory); null until it loads. */
	summary: HostSummary | null
	charts: Readonly<Record<string, Chart.Model>>
	initChart: Chart.Model
	theme: ThemeColors | null
	runtime: ChartRuntime
	timeZone: string
	onOpenInstall: M
	onChart: (metric: HostMetric, message: Chart.Message) => M
	onLinkedCursor: (message: LinkedCursorMessage) => M
	/** Try again on a failed chart. */
	onRetry: M
}>

const normalizedSeries = (metric: HostMetric, series: SeriesRead): SeriesRead =>
	(metric === "cpu" || metric === "memory") && AsyncResult.isSuccess(series)
		? AsyncResult.map(series, (data) => ({
				...data,
				rows: normalizeHostSeriesRows(metric, data.rows),
			}))
		: series

/** The Metrics panel: one strip per host metric, under one linked hover cursor and drag-to-zoom. */
export const MetricsPanel = <M>(h: Html.H<M>, inputs: MetricsPanelInputs<M>) =>
	StackedMetricsPanel(h, {
		idPrefix: "host",
		emptyGuide: InfraNoDataGuide(h, {
			target: { kind: "host", hostName: inputs.hostName },
			timeSearch: inputs.timeSearch,
			onOpenInstall: inputs.onOpenInstall,
		}),
		strips: Arr.map(METRIC_STRIPS, (strip) => {
			const seriesResult = normalizedSeries(strip.metric, inputs.series[strip.metric])
			const totals = AsyncResult.isSuccess(seriesResult) ? seriesResult.value.totals : undefined
			return {
				...strip,
				seriesLabel: SERIES_LABELS.get(strip.metric) ?? strip.metric,
				series: seriesResult,
				absolute: stripAbsolute(strip.metric, inputs.summary, totals),
				stacked: strip.metric === "cpu" || strip.metric === "memory",
				showThreshold: strip.metric === "cpu" || strip.metric === "memory",
				exploreHref: metricExplorerHref({
					metricName: strip.metricName,
					attributes: [["host.name", inputs.hostName]],
					extraClauses: strip.extraClauses,
					groupBy: strip.groupBy,
					timeSearch: inputs.timeSearch,
				}),
				exploreLabel: `Open ${strip.metricName} in Metrics Explorer`,
			}
		}),
		charts: inputs.charts,
		initChart: inputs.initChart,
		theme: inputs.theme,
		runtime: inputs.runtime,
		timeZone: inputs.timeZone,
		onChart: inputs.onChart,
		onLinkedCursor: inputs.onLinkedCursor,
		onRetry: inputs.onRetry,
	})
