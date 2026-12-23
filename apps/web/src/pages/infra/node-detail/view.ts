/** The node detail's body (Effect UI), as `page/infra/kubernetes/node/view`. */
import type { Html } from "effect/ui/html"
import { EMPTY_VALUE, formatPercent, formatUptime } from "@maple/ui/lib/format"
import type { ChartRuntime } from "@maple/views/charts/chart-runtime"
import type { LoadFailure } from "@maple/views/data/load-failure"
import type * as Chart from "@maple/views/kit/charts/Chart"
import type { ThemeColors } from "@maple/views/kit/charts/ChartEnv"
import type { LinkedCursorMessage } from "@maple/views/kit/charts/LinkedCursor"
import { EmptyMessage } from "@maple/views/kit/Empty"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { SkeletonList } from "@maple/views/kit/Skeleton"
import { VStack } from "@maple/views/kit/Stack"
import type { ChartAbsolute } from "@maple/views/lib/infra-chart-units"
import { Array as Arr, Option } from "effect"
import { AsyncResult } from "effect/reactivity"
import {
	absoluteOf,
	capacityFraction,
	formatBytesOfAllocatable,
	formatCoresOfAllocatable,
	severityLevel,
} from "../kit/format"
import type { TimeSearch } from "../../../kit/view-tabs"
import type { SeriesRead } from "../../../kit/InfraCharts"
import {
	NoMetricsMessage,
	ResourceAttributesCard,
	ResourceAttributesCardSkeleton,
} from "../../../kit/InfraDetailParts"
import { SectionHeading } from "../../../kit/SectionHeading"
import { StatRail, StatRailItem, StatRailLoading } from "../../../kit/StatRail"
import type { NodeMetric, NodeSummary, PodsPage } from "../../../queries/kubernetes"
import { AppRoute, hrefOf } from "../../../route"
import {
	CopyableMetaRow,
	createAlertHref,
	LinkedMetaRow,
	logsHrefForResource,
	metricExplorerHref,
	RailLinksGroup,
	tracesHrefForResource,
} from "../kit/DetailPivots"
import { PodTable } from "../kit/PodTable"
import { podsCount } from "../kit/pods-count"
import { failureOf, valueOf } from "../kit/results"
import { InfraNoDataGuide } from "../kit/InfraNoDataGuide"
import { StackedMetricsPanel } from "../kit/StackedMetricsPanel"

type Summary = NonNullable<NodeSummary>
type SummaryRead = AsyncResult.AsyncResult<NodeSummary, LoadFailure>

export const NODE_METRIC_STRIPS: ReadonlyArray<
	Readonly<{
		metric: NodeMetric
		label: string
		caption: string
		seriesLabel: string
		emptyHint: string
		metricName: string
	}>
> = [
	{
		metric: "cpu_utilization",
		label: "CPU / allocatable",
		caption: "Share of allocatable CPU",
		seriesLabel: "CPU / allocatable",
		emptyHint: "Requires kubeletstats k8s.node.cpu.utilization and k8s_cluster allocatable",
		metricName: "k8s.node.cpu.usage",
	},
	{
		metric: "memory_utilization",
		label: "Memory / allocatable",
		caption: "Share of allocatable memory",
		seriesLabel: "Memory / allocatable",
		emptyHint: "Requires kubeletstats memory usage and k8s_cluster allocatable",
		metricName: "k8s.node.memory.working_set",
	},
	{
		metric: "cpu_usage",
		label: "CPU cores",
		caption: "Absolute cores used",
		seriesLabel: "CPU usage",
		emptyHint: "Requires kubeletstats receiver emitting k8s.node.cpu.usage",
		metricName: "k8s.node.cpu.usage",
	},
	{
		metric: "memory_usage",
		label: "Memory",
		caption: "Node working set bytes",
		seriesLabel: "Memory working set",
		emptyHint: "Requires kubeletstats receiver emitting k8s.node.memory.working_set",
		metricName: "k8s.node.memory.working_set",
	},
	{
		metric: "uptime",
		label: "Uptime",
		caption: "Seconds since node boot",
		seriesLabel: "Uptime",
		emptyHint: "Requires kubeletstats receiver emitting k8s.node.uptime",
		metricName: "k8s.node.uptime",
	},
]

export type RightPanelInputs = Readonly<{
	nodeName: string
	cluster: string | undefined
	summary: SummaryRead
	timeSearch: TimeSearch
}>

/** Cross-signal pivots, host link, and copyable resource attributes. */
export const RightPanel = <M>(h: Html.H<M>, inputs: RightPanelInputs) => {
	const value = valueOf(inputs.summary)
	const { timeSearch, cluster } = inputs
	const nodeAttrs = [
		["k8s.node.name", inputs.nodeName],
		["k8s.cluster.name", cluster, { allowEmpty: true }],
	] as const
	const hostHref = hrefOf(AppRoute.InfraHost({ hostName: inputs.nodeName, search: timeSearch }))
	const clusterHref = cluster
		? hrefOf(AppRoute.InfraKubernetesNodes({ search: { ...timeSearch, clusters: [cluster] } }))
		: undefined
	const explore = RailLinksGroup(h, "Explore", [
		{ label: "Node logs", href: logsHrefForResource(nodeAttrs, timeSearch), icon: "FileIcon" },
		{ label: "Node traces", href: tracesHrefForResource(nodeAttrs, timeSearch), icon: "PulseIcon" },
		{
			label: "Create alert",
			href: createAlertHref({
				title: `CPU cores on ${inputs.nodeName}`,
				metricName: "k8s.node.cpu.usage",
				attributes: nodeAttrs,
			}),
			icon: "BellIcon",
		},
	])
	const related = RailLinksGroup(h, "Related", [
		{ label: "Host metrics", hint: inputs.nodeName, href: hostHref, icon: "ServerIcon" },
		clusterHref !== undefined
			? { label: "Cluster nodes", hint: cluster, href: clusterHref, icon: "KubernetesIcon" }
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
			LinkedMetaRow(h, { label: "k8s.node.name", value: value.nodeName, href: hostHref }),
			clusterHref !== undefined && cluster !== undefined
				? LinkedMetaRow(h, { label: "k8s.cluster.name", value: cluster, href: clusterHref })
				: CopyableMetaRow(h, "k8s.cluster.name", value.clusterName ?? ""),
			CopyableMetaRow(h, "k8s.node.uid", value.nodeUid),
			CopyableMetaRow(h, "k8s.kubelet.version", value.kubeletVersion),
			CopyableMetaRow(h, "container.runtime", value.containerRuntime),
		),
	)
}

const CapacityStat = <M>(h: Html.H<M>, eyebrow: string, fraction: number, subline: string) =>
	StatRailItem(h, {
		eyebrow,
		value: formatPercent(fraction),
		tone: severityLevel(fraction),
		subline,
		compact: true,
	})

const Stats = <M>(h: Html.H<M>, summary: Summary) =>
	StatRail(h, { columns: 4 }).children(
		CapacityStat(
			h,
			"CPU / allocatable",
			capacityFraction(summary.cpuUtilization, summary.cpuAllocatable),
			formatCoresOfAllocatable(summary.cpuUsage, summary.cpuAllocatable),
		),
		CapacityStat(
			h,
			"Memory / allocatable",
			capacityFraction(summary.memoryUtilization, summary.memoryAllocatable),
			formatBytesOfAllocatable(summary.memoryUsage, summary.memoryAllocatable),
		),
		StatRailItem(h, { eyebrow: "Uptime", value: formatUptime(summary.uptime), compact: true }),
		StatRailItem(h, {
			eyebrow: "Kubelet",
			value: summary.kubeletVersion || EMPTY_VALUE,
			compact: true,
		}),
	)

/** The capacity rail, its skeleton while loading, the no-metrics line or the failure card. */
export const SummaryArea = <M>(h: Html.H<M>, summary: SummaryRead, onRetry: M) => {
	const failure = failureOf(summary)
	if (failure !== null) return ErrorState(h, { failure, title: "Couldn't load node metrics", onRetry })
	const value = valueOf(summary)
	if (value !== null) return Stats(h, value)
	if (!AsyncResult.isSuccess(summary)) return StatRailLoading(h, 4, 4)
	return NoMetricsMessage(h, "node")
}

/** The allocatable a utilization chart divides by; none for usage charts or without allocatable. */
const nodeAbsolute = (metric: NodeMetric, summary: Summary | null): ChartAbsolute | undefined => {
	switch (metric) {
		case "cpu_utilization":
			return absoluteOf("cores", summary?.cpuAllocatable)
		case "memory_utilization":
			return absoluteOf("bytes", summary?.memoryAllocatable)
		case "cpu_usage":
		case "memory_usage":
		case "uptime":
			return undefined
	}
}

export type MetricsAreaInputs<M> = Readonly<{
	nodeName: string
	cluster: string | undefined
	timeSearch: TimeSearch
	/** The node's summary, for the allocatable a utilization chart divides by. */
	summary: Summary | null
	series: Readonly<Record<NodeMetric, SeriesRead>>
	charts: Readonly<Record<string, Chart.Model>>
	initChart: Chart.Model
	theme: ThemeColors | null
	runtime: ChartRuntime
	timeZone: string
	onOpenInstall: M
	onChart: (metric: NodeMetric, message: Chart.Message) => M
	onLinkedCursor: (message: LinkedCursorMessage) => M
	/** Try again on a failed chart. */
	onRetry: M
}>

/** All node metrics stacked in one linked-cursor, drag-to-zoom panel. */
export const MetricsArea = <M>(h: Html.H<M>, inputs: MetricsAreaInputs<M>) =>
	StackedMetricsPanel(h, {
		idPrefix: "node",
		emptyGuide: InfraNoDataGuide(h, {
			target: { kind: "node", nodeName: inputs.nodeName, cluster: inputs.cluster },
			timeSearch: inputs.timeSearch,
			onOpenInstall: inputs.onOpenInstall,
		}),
		strips: Arr.map(NODE_METRIC_STRIPS, (strip) => ({
			...strip,
			series: inputs.series[strip.metric],
			absolute: nodeAbsolute(strip.metric, inputs.summary),
			showThreshold: strip.metric === "cpu_utilization" || strip.metric === "memory_utilization",
			exploreHref: metricExplorerHref({
				metricName: strip.metricName,
				attributes: [
					["k8s.node.name", inputs.nodeName],
					["k8s.cluster.name", inputs.cluster, { allowEmpty: true }],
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
		onChart: inputs.onChart,
		onLinkedCursor: inputs.onLinkedCursor,
		onRetry: inputs.onRetry,
	})

export type PodsInputs<M> = Readonly<{
	onRetry: M
	timeSearch: TimeSearch
	referenceTime: string
	nowMs: number
	timeZone: string
}>

const PodsBody = <M>(
	h: Html.H<M>,
	inputs: PodsInputs<M>,
	pods: AsyncResult.AsyncResult<PodsPage, LoadFailure>,
) => {
	const page = valueOf(pods)
	const failure = failureOf(pods)
	if (page !== null)
		return page.data.length === 0
			? EmptyMessage(h, { dashed: true, className: "py-12" }).children(
					"No pods reporting on this node in this window",
				)
			: PodTable<M>(h, page.data, {
					sortBy: "saturation",
					sortDir: "desc",
					timeSearch: inputs.timeSearch,
					isWaiting: false,
					referenceTime: inputs.referenceTime,
					nowMs: inputs.nowMs,
					timeZone: inputs.timeZone,
					restarts: Option.none(),
				})
	return failure !== null
		? ErrorState(h, { failure, title: "Couldn't load pods on this node", onRetry: inputs.onRetry })
		: SkeletonList(h, { rows: 4, rowClassName: "h-9", label: "Loading pods" })
}

/** The pods the node ran in the window, busiest first. */
export const PodsOnNode = <M>(
	h: Html.H<M>,
	inputs: PodsInputs<M>,
	pods: AsyncResult.AsyncResult<PodsPage, LoadFailure>,
) =>
	h.div
		.class("space-y-3")
		.children(
			SectionHeading(h, { as: "h3", title: "Pods on this node", count: podsCount(pods) }),
			PodsBody(h, inputs, pods),
		)
