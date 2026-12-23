/** The container detail's body (Effect UI), as `page/infra/containers/detail/view`. */
import { formatBytes, formatNumber, formatPercent } from "@maple/ui/lib/format"
import type { ChartRuntime } from "@maple/views/charts/chart-runtime"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Button, LinkButton } from "@maple/views/kit/Button"
import type * as Chart from "@maple/views/kit/charts/Chart"
import type { ThemeColors } from "@maple/views/kit/charts/ChartEnv"
import { EmptyMessage } from "@maple/views/kit/Empty"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { formatSeconds } from "@maple/views/lib/infra-chart-units"
import { Array as Arr } from "effect"
import { AsyncResult } from "effect/reactivity"
import { absoluteOf, formatBytesUsedOfTotal, severityLevel } from "../kit/format"
import { canWidenTimeRange } from "../../../kit/time-controls"
import { pickTimeSearch, type TimeSearch } from "../../../kit/view-tabs"
import { AppRoute, hrefOf } from "../../../route"
import type { SeriesRead } from "../../../kit/InfraCharts"
import { ResourceAttributesCard, ResourceAttributesCardSkeleton } from "../../../kit/InfraDetailParts"
import { StatRail, StatRailItem, StatRailLoading } from "../../../kit/StatRail"
import type { ContainerMetric, ContainerSummary } from "../../../queries/infra"
import {
	CopyableMetaRow,
	createAlertHref,
	LinkedMetaRow,
	logsHrefForResource,
	metricExplorerHref,
	RailLinksGroup,
	tracesHrefForResource,
} from "../kit/DetailPivots"
import { failureOf, valueOf } from "../kit/results"
import { InfraNoDataGuide } from "../kit/InfraNoDataGuide"
import { StackedMetricsPanel } from "../kit/StackedMetricsPanel"
import { ContainerDetailMessage as Msg, type H } from "./ContainerDetailPage"

type Summary = NonNullable<ContainerSummary>
type SummaryRead = AsyncResult.AsyncResult<ContainerSummary, LoadFailure>

const DEFAULT_PRESET = "1h"

export const CONTAINER_METRIC_STRIPS: ReadonlyArray<
	Readonly<{
		metric: ContainerMetric
		label: string
		caption: string
		seriesLabel: string
		emptyHint: string
		metricName: string
	}>
> = [
	{
		metric: "cpu",
		label: "CPU",
		caption: "Container CPU utilization",
		seriesLabel: "CPU",
		emptyHint: "Requires docker_stats receiver emitting container.cpu.utilization",
		metricName: "container.cpu.utilization",
	},
	{
		metric: "memory_percent",
		label: "Memory / limit",
		caption: "Share of configured memory limit",
		seriesLabel: "Memory / limit",
		emptyHint: "Requires docker_stats container.memory.percent and a container memory limit",
		metricName: "container.memory.percent",
	},
	{
		metric: "memory_bytes",
		label: "Memory",
		caption: "Working memory footprint",
		seriesLabel: "Memory usage",
		emptyHint: "Requires docker_stats receiver emitting container.memory.usage.total",
		metricName: "container.memory.usage.total",
	},
	{
		metric: "network",
		label: "Network I/O",
		caption: "Container RX / TX throughput",
		seriesLabel: "Network I/O",
		emptyHint: "Requires docker_stats receiver emitting container.network.io.*",
		metricName: "container.network.io.usage.rx_bytes",
	},
	{
		metric: "disk_io",
		label: "Block I/O",
		caption: "Disk read / write activity",
		seriesLabel: "Block I/O",
		emptyHint: "Requires docker_stats receiver emitting container.blockio.*",
		metricName: "container.blockio.io_service_bytes_recursive",
	},
]

export type RightPanelInputs = Readonly<{
	containerName: string
	hostName: string | undefined
	summary: SummaryRead
	timeSearch: TimeSearch
}>

/** Cross-signal pivots, related host/containers links, and copyable resource attributes. */
export const RightPanel = (h: H, inputs: RightPanelInputs) => {
	const value = valueOf(inputs.summary)
	const { timeSearch } = inputs
	const hostName = value?.hostName || inputs.hostName
	// Docker filelog stamps `container.id`, while app OTLP often stamps `container.name`.
	const logAttrs = value?.containerId
		? ([["container.id", value.containerId]] as const)
		: ([["container.name", inputs.containerName]] as const)
	const traceAttrs = [
		["container.name", inputs.containerName],
		["host.name", hostName],
	] as const
	const explore = RailLinksGroup(h, "Explore", [
		{ label: "Container logs", href: logsHrefForResource(logAttrs, timeSearch), icon: "FileIcon" },
		{ label: "Container traces", href: tracesHrefForResource(traceAttrs, timeSearch), icon: "PulseIcon" },
		{
			label: "Create alert",
			href: createAlertHref({
				title: `CPU on ${inputs.containerName}`,
				metricName: "container.cpu.utilization",
				attributes: traceAttrs,
			}),
			icon: "BellIcon",
		},
	])
	const hostHref = hostName ? hrefOf(AppRoute.InfraHost({ hostName, search: timeSearch })) : undefined
	const hostContainersHref = hostName
		? hrefOf(AppRoute.InfraContainers({ search: { ...timeSearch, hostNames: [hostName] } }))
		: undefined
	const composeHref = value?.composeProject
		? hrefOf(
				AppRoute.InfraContainers({
					search: { ...timeSearch, composeProjects: [value.composeProject] },
				}),
			)
		: undefined
	const related = RailLinksGroup(h, "Related", [
		hostHref !== undefined ? { label: "Host", hint: hostName, href: hostHref, icon: "ServerIcon" } : null,
		hostContainersHref !== undefined
			? { label: "Containers on host", hint: hostName, href: hostContainersHref, icon: "BoxIcon" }
			: null,
		composeHref !== undefined && value?.composeProject
			? { label: "Compose project", hint: value.composeProject, href: composeHref, icon: "LayersIcon" }
			: null,
	])
	if (value === null) {
		const isLoading = failureOf(inputs.summary) === null && !AsyncResult.isSuccess(inputs.summary)
		return VStack(h).children(explore, related, isLoading ? ResourceAttributesCardSkeleton(h) : null)
	}
	return VStack(h).children(
		explore,
		related,
		ResourceAttributesCard(h).children(
			CopyableMetaRow(h, "container.name", value.containerName),
			CopyableMetaRow(h, "container.id", value.containerId),
			CopyableMetaRow(h, "container.image.name", value.imageName),
			CopyableMetaRow(h, "container.runtime", value.runtime),
			hostHref !== undefined
				? LinkedMetaRow(h, { label: "host.name", value: value.hostName, href: hostHref })
				: CopyableMetaRow(h, "host.name", value.hostName),
			composeHref !== undefined
				? LinkedMetaRow(h, {
						label: "compose.project",
						value: value.composeProject,
						href: composeHref,
					})
				: CopyableMetaRow(h, "compose.project", value.composeProject),
			CopyableMetaRow(h, "compose.service", value.composeService),
		),
	)
}

const Stats = (h: H, summary: Summary) =>
	StatRail(h, { columns: 5 }).children(
		StatRailItem(h, {
			eyebrow: "CPU",
			value: formatPercent(summary.cpuPct),
			tone: severityLevel(summary.cpuPct),
			compact: true,
		}),
		StatRailItem(h, {
			eyebrow: "Memory vs limit",
			value: formatPercent(summary.memoryPct),
			tone: severityLevel(summary.memoryPct),
			subline: formatBytesUsedOfTotal(summary.memoryBytesAvg, summary.memoryLimitBytes),
			compact: true,
		}),
		StatRailItem(h, { eyebrow: "Memory", value: formatBytes(summary.memoryBytesAvg), compact: true }),
		StatRailItem(h, {
			eyebrow: "Restarts",
			value: formatNumber(summary.restartsDelta),
			tone: summary.restartsDelta > 0 ? "warn" : undefined,
			compact: true,
		}),
		StatRailItem(h, { eyebrow: "Uptime", value: formatSeconds(summary.uptimeSeconds), compact: true }),
	)

type Search = Parameters<typeof canWidenTimeRange>[0]

const NoData = (h: H, search: Search) =>
	EmptyMessage(h, {
		dashed: true,
		className: "flex flex-wrap items-center justify-between gap-3 px-5 py-4 text-left",
	}).children(
		Typography(h, { size: "sm", tone: "muted", className: "min-w-0 flex-1" }).children(
			"This container sent no metrics in this window. It may have stopped earlier. Try a wider range, or follow the checks below.",
		),
		HStack(h, { gap: "2", wrap: true, className: "shrink-0" }).children(
			canWidenTimeRange(search, DEFAULT_PRESET) &&
				Button(h, { variant: "outline", size: "sm" }, ["Show last 7 days"]).on(
					"click",
					Msg.ClickedWidenRange(),
				),
			LinkButton(
				h,
				{
					variant: "outline",
					size: "sm",
					href: hrefOf(AppRoute.InfraContainers({ search: pickTimeSearch(search) })),
				},
				["Back to containers"],
			),
		),
	)

/** The stat rail, its skeleton, the no-data message or the failure card. */
export const SummaryArea = (h: H, summary: SummaryRead, search: Search) => {
	const failure = failureOf(summary)
	if (failure !== null)
		return ErrorState(h, {
			failure,
			title: "Couldn't load container metrics",
			onRetry: Msg.ClickedRetrySummary(),
		})
	if (!AsyncResult.isSuccess(summary)) return StatRailLoading(h, 5, 5)
	return summary.value === null ? NoData(h, search) : Stats(h, summary.value)
}

export type MetricsAreaInputs = Readonly<{
	containerName: string
	hostName: string | undefined
	timeSearch: TimeSearch
	/** The container's summary, for the memory limit its percent chart divides by. */
	summary: Summary | null
	series: Readonly<Record<ContainerMetric, SeriesRead>>
	charts: Readonly<Record<string, Chart.Model>>
	initChart: Chart.Model
	theme: ThemeColors | null
	runtime: ChartRuntime
	timeZone: string
}>

/** All container metrics stacked in one linked-cursor, drag-to-zoom panel. */
export const MetricsArea = (h: H, inputs: MetricsAreaInputs) =>
	StackedMetricsPanel(h, {
		idPrefix: "container",
		emptyGuide: InfraNoDataGuide(h, {
			target: {
				kind: "container",
				containerName: inputs.containerName,
				containerId: inputs.summary?.containerId,
				hostName: inputs.hostName,
			},
			timeSearch: inputs.timeSearch,
			onOpenInstall: Msg.ClickedOpenInstall(),
		}),
		strips: Arr.map(CONTAINER_METRIC_STRIPS, (strip) => ({
			...strip,
			series: inputs.series[strip.metric],
			// Memory only: docker's CPU percent is not a share of a core count on every runtime.
			absolute:
				strip.metric === "memory_percent"
					? absoluteOf("bytes", inputs.summary?.memoryLimitBytes)
					: undefined,
			showThreshold: strip.metric === "cpu" || strip.metric === "memory_percent",
			exploreHref: metricExplorerHref({
				metricName: strip.metricName,
				attributes: [
					["container.name", inputs.containerName],
					["host.name", inputs.hostName],
				],
				timeSearch: inputs.timeSearch,
			}),
			exploreLabel: `Open ${strip.metricName} in Metrics Explorer`,
		})),
		charts: inputs.charts,
		initChart: inputs.initChart,
		theme: inputs.theme,
		runtime: inputs.runtime,
		timeZone: inputs.timeZone,
		onChart: (metric: ContainerMetric, message) => Msg.GotChartMessage({ metric, message }),
		onLinkedCursor: (message) => Msg.GotLinkedCursor({ message }),
		onRetry: Msg.ClickedReload(),
	})
