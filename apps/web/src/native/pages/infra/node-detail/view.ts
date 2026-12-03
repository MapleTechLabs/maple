// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The node detail's body (Effect UI), as `page/infra/kubernetes/node/view`. */
import type { Html } from "@effect/ui/html"
import { EMPTY_VALUE, formatPercent, formatUptime } from "@maple/ui/lib/format"
import type { ChartRuntime } from "@maple/views/charts/chart-runtime"
import type { LoadFailure } from "@maple/views/data/load-failure"
import type * as Chart from "@maple/views/kit/charts/Chart"
import type { ThemeColors } from "@maple/views/kit/charts/ChartEnv"
import { DetailRailMetaRow } from "@maple/views/kit/DetailRail"
import { EmptyMessage } from "@maple/views/kit/Empty"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { SegmentedSelect } from "@maple/views/kit/SegmentedSelect"
import { SkeletonList } from "@maple/views/kit/Skeleton"
import { Option } from "effect"
import { AsyncResult } from "effect/reactivity"
import {
	absoluteOf,
	capacityFraction,
	formatBytesOfAllocatable,
	formatCoresOfAllocatable,
	severityLevel,
} from "../kit/format"
import type { TimeSearch } from "../../../model/kit/view-tabs"
import { K8sChart, type SeriesRead } from "../../../kit/InfraCharts"
import {
	NoMetricsMessage,
	ResourceAttributesCard,
	ResourceAttributesCardSkeleton,
} from "../../../kit/InfraDetailParts"
import { SectionHeading } from "../../../kit/SectionHeading"
import { StatRail, StatRailItem } from "../../../kit/StatRail"
import type { ChartAbsolute } from "@maple/views/lib/infra-chart-units"
import type { NodeMetric, NodeSummary, PodsPage } from "../../../queries/kubernetes"
import { PodTable } from "../kit/PodTable"
import { failureOf, valueOf } from "../kit/results"

type Summary = NonNullable<NodeSummary>

const METRIC_OPTIONS: ReadonlyArray<Readonly<{ value: NodeMetric; label: string }>> = [
	{ value: "cpu_usage", label: "CPU cores" },
	{ value: "cpu_utilization", label: "CPU / allocatable" },
	{ value: "memory_usage", label: "Memory" },
	{ value: "memory_utilization", label: "Memory / allocatable" },
	{ value: "uptime", label: "Uptime" },
]

const METRIC_LABELS = new Map<NodeMetric, string>([
	["cpu_usage", "CPU usage"],
	["cpu_utilization", "CPU / allocatable"],
	["memory_usage", "Memory working set"],
	["memory_utilization", "Memory / allocatable"],
	["uptime", "Uptime"],
])

/** The attributes rail; its skeleton while loading, nothing once the read failed or is empty. */
export const RightPanel = <M>(h: Html.H<M>, summary: AsyncResult.AsyncResult<NodeSummary, LoadFailure>) => {
	const value = valueOf(summary)
	if (value !== null)
		return ResourceAttributesCard(h).children(
			DetailRailMetaRow(h, { label: "k8s.node.name", value: value.nodeName }),
			DetailRailMetaRow(h, { label: "k8s.node.uid", value: value.nodeUid }),
			DetailRailMetaRow(h, { label: "k8s.kubelet.version", value: value.kubeletVersion }),
			DetailRailMetaRow(h, { label: "container.runtime", value: value.containerRuntime }),
		)
	return failureOf(summary) === null && !AsyncResult.isSuccess(summary)
		? ResourceAttributesCardSkeleton(h)
		: undefined
}

const CapacityStat = <M>(h: Html.H<M>, eyebrow: string, fraction: number, subline: string) =>
	StatRailItem(h, {
		eyebrow,
		value: formatPercent(fraction),
		tone: severityLevel(fraction),
		subline,
		compact: true,
	})

/** The capacity rail; the no-metrics line while there is no summary to show. */
export const Stats = <M>(h: Html.H<M>, summary: Summary | null) =>
	summary === null
		? NoMetricsMessage(h, "node")
		: StatRail(h, { columns: 4 }).children(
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

export type MetricAreaInputs<M> = Readonly<{
	metric: NodeMetric
	/** The node's summary, for the allocatable a utilization chart divides by. */
	summary: Summary | null
	series: SeriesRead
	chart: Chart.Model
	theme: ThemeColors | null
	runtime: ChartRuntime
	timeZone: string
	onMetric: (metric: NodeMetric) => M
	onChart: (message: Chart.Message) => M
}>

/** The metric tabs and the selected metric's chart. */
export const MetricArea = <M>(h: Html.H<M>, inputs: MetricAreaInputs<M>) =>
	h.div.class("space-y-3").children(
		SegmentedSelect(h, {
			size: "xs",
			options: METRIC_OPTIONS,
			value: inputs.metric,
			onChange: inputs.onMetric,
			ariaLabel: "Metric",
		}),
		K8sChart(h, {
			model: inputs.chart,
			onMessage: inputs.onChart,
			series: inputs.series,
			chartId: `node-${inputs.metric}`,
			seriesLabel: METRIC_LABELS.get(inputs.metric) ?? inputs.metric,
			absolute: nodeAbsolute(inputs.metric, inputs.summary),
			theme: inputs.theme,
			runtime: inputs.runtime,
			timeZone: inputs.timeZone,
		}),
	)

export type PodsInputs = Readonly<{
	timeSearch: TimeSearch
	referenceTime: string
	nowMs: number
	timeZone: string
}>

const PodsBody = <M>(
	h: Html.H<M>,
	inputs: PodsInputs,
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
		? ErrorState(h, { failure, title: "Couldn't load pods on this node" })
		: SkeletonList(h, { rows: 4, rowClassName: "h-9", label: "Loading pods" })
}

/** The pods the node ran in the window, busiest first. */
export const PodsOnNode = <M>(
	h: Html.H<M>,
	inputs: PodsInputs,
	pods: AsyncResult.AsyncResult<PodsPage, LoadFailure>,
) =>
	h.div
		.class("space-y-3")
		.children(SectionHeading(h, { as: "h3", title: "Pods on this node" }), PodsBody(h, inputs, pods))
