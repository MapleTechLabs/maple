/** The workload detail's body (Effect UI), as `page/infra/kubernetes/workload/view`. */
import type { Html } from "effect/ui/html"
import { EMPTY_VALUE, formatPercent } from "@maple/ui/lib/format"
import type { ChartRuntime } from "@maple/views/charts/chart-runtime"
import type { LoadFailure } from "@maple/views/data/load-failure"
import type * as Chart from "@maple/views/kit/charts/Chart"
import type { ThemeColors } from "@maple/views/kit/charts/ChartEnv"
import type { LinkedCursorMessage } from "@maple/views/kit/charts/LinkedCursor"
import { EmptyMessage } from "@maple/views/kit/Empty"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Label } from "@maple/views/kit/Label"
import { VStack } from "@maple/views/kit/Stack"
import { SwitchControl } from "@maple/views/kit/Switch"
import type { ChartAbsolute } from "@maple/views/lib/infra-chart-units"
import { Array as Arr, Option } from "effect"
import { AsyncResult } from "effect/reactivity"
import {
	absoluteOf,
	formatBytesUsedOfTotal,
	formatCoresUsedOfLimit,
	formatShareOfLimit,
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
import type { PodsPage, WorkloadKind, WorkloadMetric, WorkloadSummary } from "../../../queries/kubernetes"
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
import { PodTable, PodTableLoading } from "../kit/PodTable"
import { podsCount } from "../kit/pods-count"
import { failureOf, valueOf } from "../kit/results"
import { InfraNoDataGuide } from "../kit/InfraNoDataGuide"
import { StackedMetricsPanel } from "../kit/StackedMetricsPanel"

type Summary = NonNullable<WorkloadSummary>
type SummaryRead = AsyncResult.AsyncResult<WorkloadSummary, LoadFailure>

export const WORKLOAD_METRIC_STRIPS: ReadonlyArray<
	Readonly<{
		metric: WorkloadMetric
		label: string
		caption: string
		seriesLabel: string
		emptyHint: string
		metricName: string
	}>
> = [
	{
		metric: "cpu_limit",
		label: "CPU / limit",
		caption: "Share of container CPU limits",
		seriesLabel: "CPU / limit",
		emptyHint: "Only reports when containers define resources.limits.cpu in the Pod template",
		metricName: "k8s.pod.cpu_limit_utilization",
	},
	{
		metric: "memory_limit",
		label: "Memory / limit",
		caption: "Share of container memory limits",
		seriesLabel: "Memory / limit",
		emptyHint: "Only reports when containers define resources.limits.memory in the Pod template",
		metricName: "k8s.pod.memory_limit_utilization",
	},
	{
		metric: "cpu_usage",
		label: "CPU cores",
		caption: "Absolute cores consumed",
		seriesLabel: "CPU usage",
		emptyHint: "Requires kubeletstats receiver emitting k8s.pod.cpu.usage",
		metricName: "k8s.pod.cpu.usage",
	},
]

export const KIND_LABEL = new Map<WorkloadKind, string>([
	["deployment", "Deployment"],
	["statefulset", "StatefulSet"],
	["daemonset", "DaemonSet"],
	["job", "Job"],
])

export type RightPanelInputs = Readonly<{
	kind: WorkloadKind
	workloadName: string
	namespace: string | undefined
	summary: SummaryRead
	timeSearch: TimeSearch
}>

/** Cross-signal pivots, related namespace views, and copyable resource attributes. */
export const RightPanel = <M>(h: Html.H<M>, inputs: RightPanelInputs) => {
	const value = valueOf(inputs.summary)
	const { timeSearch, namespace } = inputs
	const resourceAttrs = [
		[`k8s.${inputs.kind}.name`, inputs.workloadName],
		["k8s.namespace.name", namespace],
	] as const
	const explore = RailLinksGroup(h, "Explore", [
		{ label: "Workload logs", href: logsHrefForResource(resourceAttrs, timeSearch), icon: "FileIcon" },
		{
			label: "Workload traces",
			href: tracesHrefForResource(resourceAttrs, timeSearch),
			icon: "PulseIcon",
		},
		{
			label: "Kubernetes services",
			href: hrefOf(AppRoute.InfraKubernetesServices({ search: timeSearch })),
			icon: "NetworkNodesIcon",
		},
		{
			label: "Create alert",
			href: createAlertHref({
				title: `CPU cores per pod on ${inputs.workloadName}`,
				metricName: "k8s.pod.cpu.usage",
				attributes: resourceAttrs,
			}),
			icon: "BellIcon",
		},
	])
	const namespacePodsHref = namespace
		? hrefOf(AppRoute.InfraKubernetesPods({ search: { ...timeSearch, namespaces: [namespace] } }))
		: undefined
	const namespaceWorkloadsHref = namespace
		? hrefOf(
				AppRoute.InfraKubernetesWorkloads({
					search: { ...timeSearch, kind: inputs.kind, namespaces: [namespace] },
				}),
			)
		: undefined
	const related = RailLinksGroup(h, "Related", [
		namespacePodsHref !== undefined && namespace
			? { label: "Namespace pods", hint: namespace, href: namespacePodsHref, icon: "KubernetesIcon" }
			: null,
		namespaceWorkloadsHref !== undefined && namespace
			? {
					label: "Namespace workloads",
					hint: namespace,
					href: namespaceWorkloadsHref,
					icon: "LayersIcon",
				}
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
			CopyableMetaRow(h, "kind", KIND_LABEL.get(inputs.kind)),
			CopyableMetaRow(h, `k8s.${inputs.kind}.name`, value.workloadName),
			namespaceWorkloadsHref !== undefined
				? LinkedMetaRow(h, {
						label: "k8s.namespace.name",
						value: value.namespace,
						href: namespaceWorkloadsHref,
					})
				: CopyableMetaRow(h, "k8s.namespace.name", value.namespace),
			CopyableMetaRow(h, "pods", String(value.podCount)),
		),
	)
}

const Stats = <M>(h: Html.H<M>, summary: Summary) =>
	StatRail(h, {}).children(
		StatRailItem(h, { eyebrow: "Pods", value: String(summary.podCount), compact: true }),
		StatRailItem(h, {
			eyebrow: "Avg CPU vs limit",
			value: formatPercent(summary.avgCpuLimitPct),
			tone: severityLevel(summary.avgCpuLimitPct),
			subline: formatShareOfLimit(
				summary.avgCpuLimitPct,
				summary.cpuLimitCores,
				formatCoresUsedOfLimit,
				summary.avgCpuUsage,
			),
			compact: true,
		}),
		StatRailItem(h, {
			eyebrow: "Avg memory vs limit",
			value: formatPercent(summary.avgMemoryLimitPct),
			tone: severityLevel(summary.avgMemoryLimitPct),
			subline: formatShareOfLimit(
				summary.avgMemoryLimitPct,
				summary.memoryLimitBytes,
				formatBytesUsedOfTotal,
				summary.avgMemoryUsage,
			),
			compact: true,
		}),
		StatRailItem(h, {
			eyebrow: "Avg CPU cores",
			value: Number.isFinite(summary.avgCpuUsage) ? summary.avgCpuUsage.toFixed(3) : EMPTY_VALUE,
			compact: true,
		}),
	)

/** The stat rail, its skeleton, the no-metrics line or the failure card. */
export const SummaryArea = <M>(h: Html.H<M>, summary: SummaryRead, onRetry: M) => {
	const failure = failureOf(summary)
	if (failure !== null) return ErrorState(h, { failure, title: "Couldn't load workload metrics", onRetry })
	if (!AsyncResult.isSuccess(summary)) return StatRailLoading(h)
	return summary.value === null ? NoMetricsMessage(h, "workload") : Stats(h, summary.value)
}

/** The pods' one limit behind a share chart, in cores or bytes; none when they disagree or for usage. */
const workloadAbsolute = (metric: WorkloadMetric, summary: Summary | null): ChartAbsolute | undefined => {
	switch (metric) {
		case "cpu_limit":
			return absoluteOf("cores", summary?.cpuLimitCores)
		case "memory_limit":
			return absoluteOf("bytes", summary?.memoryLimitBytes)
		case "cpu_usage":
			return undefined
	}
}

export type ChartAreaInputs<M> = Readonly<{
	kind: WorkloadKind
	workloadName: string
	namespace: string | undefined
	timeSearch: TimeSearch
	/** The workload's summary, for the one limit a share chart divides by. */
	summary: Summary | null
	groupByPod: boolean
	series: Readonly<Record<WorkloadMetric, SeriesRead>>
	charts: Readonly<Record<string, Chart.Model>>
	initChart: Chart.Model
	theme: ThemeColors | null
	runtime: ChartRuntime
	timeZone: string
	onOpenInstall: M
	onGroupByPod: (isChecked: boolean) => M
	onChart: (metric: WorkloadMetric, message: Chart.Message) => M
	onLinkedCursor: (message: LinkedCursorMessage) => M
	/** Try again on a failed chart. */
	onRetry: M
}>

/** All workload metrics stacked in one linked-cursor, drag-to-zoom panel with per-pod toggle. */
export const ChartArea = <M>(h: Html.H<M>, inputs: ChartAreaInputs<M>) =>
	StackedMetricsPanel(h, {
		idPrefix: "workload",
		emptyGuide: InfraNoDataGuide(h, {
			target: {
				kind: "workload",
				workloadKind: inputs.kind,
				workloadName: inputs.workloadName,
				namespace: inputs.namespace,
			},
			timeSearch: inputs.timeSearch,
			onOpenInstall: inputs.onOpenInstall,
		}),
		headerAction: Label(h, {
			className: "cursor-pointer font-normal text-2xs text-muted-foreground sm:text-2xs",
		})
			.attr("id", "workload-group-by-pod-label")
			.children(
				...SwitchControl(h, {
					id: "workload-group-by-pod",
					inputId: "workload-group-by-pod-input",
					isChecked: inputs.groupByPod,
					labelledBy: "workload-group-by-pod-label",
					onToggle: inputs.onGroupByPod(!inputs.groupByPod),
				}),
				"Per-pod breakdown",
			),
		strips: Arr.map(WORKLOAD_METRIC_STRIPS, (strip) => ({
			...strip,
			series: inputs.series[strip.metric],
			absolute: workloadAbsolute(strip.metric, inputs.summary),
			showThreshold: strip.metric === "cpu_limit" || strip.metric === "memory_limit",
			exploreHref: metricExplorerHref({
				metricName: strip.metricName,
				attributes: [
					[`k8s.${inputs.kind}.name`, inputs.workloadName],
					["k8s.namespace.name", inputs.namespace],
				],
				groupBy: inputs.groupByPod ? "resource.k8s.pod.name" : undefined,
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
	timeSearch: TimeSearch
	referenceTime: string
	nowMs: number
	timeZone: string
	onRetry: M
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
					"No pods reporting for this workload in this window",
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
		? ErrorState(h, { failure, title: "Couldn't load workload pods", onRetry: inputs.onRetry })
		: PodTableLoading(h)
}

/** The workload's pods in the window, busiest first. */
export const WorkloadPods = <M>(
	h: Html.H<M>,
	inputs: PodsInputs<M>,
	pods: AsyncResult.AsyncResult<PodsPage, LoadFailure>,
) =>
	h.div
		.class("space-y-3")
		.children(
			SectionHeading(h, { as: "h3", title: "Pods", count: podsCount(pods) }),
			PodsBody(h, inputs, pods),
		)
