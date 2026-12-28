/** The pod detail's body (Effect UI), as `page/infra/kubernetes/pod/view` and `pod-restarts-view`. */
import type { Html } from "effect/ui/html"
import { EMPTY_VALUE, formatPercent } from "@maple/ui/lib/format"
import { TONE_TEXT } from "@maple/ui/lib/tone"
import { cn } from "@maple/ui/lib/utils"
import type { ChartRuntime } from "@maple/views/charts/chart-runtime"
import type { LoadFailure } from "@maple/views/data/load-failure"
import type * as Chart from "@maple/views/kit/charts/Chart"
import type { ThemeColors } from "@maple/views/kit/charts/ChartEnv"
import type { LinkedCursorMessage } from "@maple/views/kit/charts/LinkedCursor"
import { columnClass } from "@maple/views/kit/Column"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Array as Arr, String as Str } from "effect"
import { AsyncResult } from "effect/reactivity"
import { podAbsolute, podShareFigures, severityLevel } from "../kit/format"
import { restartTone, summarizePodRestarts } from "../model/kubernetes/pod-restarts"
import { ColumnHead, DataTable } from "../../../kit/DataTable"
import type { SeriesRead } from "../../../kit/InfraCharts"
import {
	NoMetricsMessage,
	ResourceAttributesCard,
	ResourceAttributesCardSkeleton,
} from "../../../kit/InfraDetailParts"
import { SectionHeading } from "../../../kit/SectionHeading"
import { StatRail, StatRailItem, StatRailItemSkeleton, StatRailLoading } from "../../../kit/StatRail"
import type { TimeSearch } from "../../../kit/view-tabs"
import {
	POD_METRIC_LABELS,
	type PodMetric,
	type PodSummary,
	type RestartRow,
	type WorkloadKind,
} from "../../../queries/kubernetes"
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
import { valueOf, failureOf } from "../kit/results"
import { InfraNoDataGuide } from "../kit/InfraNoDataGuide"
import { StackedMetricsPanel } from "../kit/StackedMetricsPanel"

type Summary = NonNullable<PodSummary>
type SummaryRead = AsyncResult.AsyncResult<PodSummary, LoadFailure>
type RestartsRead = AsyncResult.AsyncResult<ReadonlyArray<RestartRow>, LoadFailure>

export const POD_METRIC_STRIPS: ReadonlyArray<
	Readonly<{ metric: PodMetric; label: string; caption: string; emptyHint: string; metricName: string }>
> = [
	{
		metric: "cpu_limit",
		label: "CPU / limit",
		caption: "Share of container CPU limits",
		emptyHint: "Only reports when containers define resources.limits.cpu in the Pod spec",
		metricName: "k8s.pod.cpu_limit_utilization",
	},
	{
		metric: "memory_limit",
		label: "Memory / limit",
		caption: "Share of container memory limits",
		emptyHint: "Only reports when containers define resources.limits.memory in the Pod spec",
		metricName: "k8s.pod.memory_limit_utilization",
	},
	{
		metric: "cpu_usage",
		label: "CPU cores",
		caption: "Absolute cores consumed",
		emptyHint: "Requires kubeletstats receiver emitting k8s.pod.cpu.usage",
		metricName: "k8s.pod.cpu.usage",
	},
	{
		metric: "cpu_request",
		label: "CPU / request",
		caption: "Share of requested CPU",
		emptyHint: "Only reports when containers define resources.requests.cpu in the Pod spec",
		metricName: "k8s.pod.cpu_request_utilization",
	},
	{
		metric: "memory_request",
		label: "Memory / request",
		caption: "Share of requested memory",
		emptyHint: "Only reports when containers define resources.requests.memory in the Pod spec",
		metricName: "k8s.pod.memory_request_utilization",
	},
]

export type PodWorkloadOwner = Readonly<{
	kind: WorkloadKind
	shortKind: string
	label: string
	name: string
}>

export const podWorkloadOf = (summary: Summary): PodWorkloadOwner | null => {
	if (summary.deploymentName)
		return { kind: "deployment", shortKind: "deploy", label: "Deployment", name: summary.deploymentName }
	if (summary.statefulsetName)
		return { kind: "statefulset", shortKind: "sts", label: "StatefulSet", name: summary.statefulsetName }
	if (summary.daemonsetName)
		return { kind: "daemonset", shortKind: "ds", label: "DaemonSet", name: summary.daemonsetName }
	if (summary.jobName) return { kind: "job", shortKind: "job", label: "Job", name: summary.jobName }
	return null
}

export type RightPanelInputs = Readonly<{
	podName: string
	namespace: string | undefined
	summary: SummaryRead
	timeSearch: TimeSearch
}>

/** Cross-signal pivots, related K8s resources, and copyable/clickable resource attributes. */
export const RightPanel = <M>(h: Html.H<M>, inputs: RightPanelInputs) => {
	const value = valueOf(inputs.summary)
	const { timeSearch, namespace } = inputs
	const resourceAttrs = [
		["k8s.pod.name", inputs.podName],
		["k8s.namespace.name", namespace],
	] as const
	const explore = RailLinksGroup(h, "Explore", [
		{ label: "Pod logs", href: logsHrefForResource(resourceAttrs, timeSearch), icon: "FileIcon" },
		{ label: "Pod traces", href: tracesHrefForResource(resourceAttrs, timeSearch), icon: "PulseIcon" },
		{
			label: "Create alert",
			href: createAlertHref({
				title: `CPU cores on ${inputs.podName}`,
				metricName: "k8s.pod.cpu.usage",
				attributes: resourceAttrs,
			}),
			icon: "BellIcon",
		},
	])
	if (value === null) {
		const isLoading = failureOf(inputs.summary) === null && !AsyncResult.isSuccess(inputs.summary)
		return VStack(h).children(explore, isLoading ? ResourceAttributesCardSkeleton(h) : null)
	}
	const workload = podWorkloadOf(value)
	const nodeHref = value.nodeName
		? hrefOf(
				AppRoute.InfraKubernetesNode({
					nodeName: value.nodeName,
					search:
						value.clusterName !== undefined
							? { ...timeSearch, cluster: value.clusterName }
							: timeSearch,
				}),
			)
		: undefined
	const workloadHref =
		workload !== null
			? hrefOf(
					AppRoute.InfraKubernetesWorkload({
						kind: workload.kind,
						workloadName: workload.name,
						search: namespace ? { ...timeSearch, namespace } : timeSearch,
					}),
				)
			: undefined
	const namespaceHref = value.namespace
		? hrefOf(AppRoute.InfraKubernetesPods({ search: { ...timeSearch, namespaces: [value.namespace] } }))
		: undefined
	const related = RailLinksGroup(h, "Related", [
		workload !== null && workloadHref !== undefined
			? { label: workload.label, hint: workload.name, href: workloadHref, icon: "LayersIcon" }
			: null,
		nodeHref !== undefined
			? { label: "Node", hint: value.nodeName, href: nodeHref, icon: "ServerIcon" }
			: null,
		namespaceHref !== undefined
			? { label: "Namespace pods", hint: value.namespace, href: namespaceHref, icon: "KubernetesIcon" }
			: null,
	])
	return VStack(h).children(
		explore,
		related,
		ResourceAttributesCard(h).children(
			CopyableMetaRow(h, "k8s.pod.name", value.podName),
			namespaceHref !== undefined
				? LinkedMetaRow(h, {
						label: "k8s.namespace.name",
						value: value.namespace,
						href: namespaceHref,
					})
				: CopyableMetaRow(h, "k8s.namespace.name", value.namespace),
			nodeHref !== undefined
				? LinkedMetaRow(h, { label: "k8s.node.name", value: value.nodeName, href: nodeHref })
				: CopyableMetaRow(h, "k8s.node.name", value.nodeName),
			CopyableMetaRow(h, "k8s.pod.uid", value.podUid),
			CopyableMetaRow(h, "k8s.pod.qos_class", value.qosClass),
			workload !== null && workload.kind === "deployment" && workloadHref !== undefined
				? LinkedMetaRow(h, {
						label: "k8s.deployment.name",
						value: value.deploymentName,
						href: workloadHref,
					})
				: CopyableMetaRow(h, "k8s.deployment.name", value.deploymentName),
			workload !== null && workload.kind === "statefulset" && workloadHref !== undefined
				? LinkedMetaRow(h, {
						label: "k8s.statefulset.name",
						value: value.statefulsetName,
						href: workloadHref,
					})
				: CopyableMetaRow(h, "k8s.statefulset.name", value.statefulsetName),
			workload !== null && workload.kind === "daemonset" && workloadHref !== undefined
				? LinkedMetaRow(h, {
						label: "k8s.daemonset.name",
						value: value.daemonsetName,
						href: workloadHref,
					})
				: CopyableMetaRow(h, "k8s.daemonset.name", value.daemonsetName),
			workload !== null && workload.kind === "job" && workloadHref !== undefined
				? LinkedMetaRow(h, { label: "k8s.job.name", value: workload.name, href: workloadHref })
				: null,
			CopyableMetaRow(h, "k8s.pod.start_time", value.podStartTime),
		),
	)
}

/** The restarts tile for the stat rail. */
const RestartsStat = <M>(h: Html.H<M>, restarts: RestartsRead) => {
	const rows = valueOf(restarts)
	if (rows === null)
		return failureOf(restarts) === null
			? StatRailItemSkeleton(h)
			: StatRailItem(h, { eyebrow: "Restarts", value: EMPTY_VALUE, hint: "unavailable", compact: true })
	// No rows means the cluster collector isn't reporting this pod, not zero restarts.
	if (rows.length === 0)
		return StatRailItem(h, {
			eyebrow: "Restarts",
			value: EMPTY_VALUE,
			hint: "not reported",
			compact: true,
		})
	const summary = summarizePodRestarts(rows).values().next().value
	const count = summary?.restarts ?? 0
	const reason = summary?.lastTerminatedReason ?? ""
	return StatRailItem(h, {
		eyebrow: "Restarts",
		value: String(count),
		hint: `of ${summary?.totalRestarts ?? 0} total`,
		subline: reason ? `Last: ${reason}` : undefined,
		tone: restartTone(count, reason),
		compact: true,
	})
}

const Stats = <M>(h: Html.H<M>, summary: Summary, restarts: RestartsRead) => {
	const figures = podShareFigures(summary)
	return StatRail(h, { columns: 5 }).children(
		StatRailItem(h, {
			eyebrow: "CPU vs limit",
			value: formatPercent(summary.cpuLimitPct),
			tone: severityLevel(summary.cpuLimitPct),
			subline: figures.cpuLimit,
			compact: true,
		}),
		StatRailItem(h, {
			eyebrow: "CPU vs request",
			value: formatPercent(summary.cpuRequestPct),
			subline: figures.cpuRequest,
			compact: true,
		}),
		StatRailItem(h, {
			eyebrow: "Memory vs limit",
			value: formatPercent(summary.memoryLimitPct),
			tone: severityLevel(summary.memoryLimitPct),
			subline: figures.memoryLimit,
			compact: true,
		}),
		StatRailItem(h, {
			eyebrow: "Memory vs request",
			value: formatPercent(summary.memoryRequestPct),
			subline: figures.memoryRequest,
			compact: true,
		}),
		RestartsStat(h, restarts),
	)
}

/** The stat rail, its skeleton, the no-metrics line or the failure card. */
export const SummaryArea = <M>(h: Html.H<M>, summary: SummaryRead, restarts: RestartsRead, onRetry: M) => {
	const failure = failureOf(summary)
	if (failure !== null) return ErrorState(h, { failure, title: "Couldn't load pod metrics", onRetry })
	if (!AsyncResult.isSuccess(summary)) return StatRailLoading(h, 5, 5)
	return summary.value === null ? NoMetricsMessage(h, "pod") : Stats(h, summary.value, restarts)
}

export type MetricsAreaInputs<M> = Readonly<{
	podName: string
	namespace: string | undefined
	timeSearch: TimeSearch
	series: Readonly<Record<PodMetric, SeriesRead>>
	/** The pod's summary, for the limit or request a share chart divides by. */
	summary: Summary | null
	charts: Readonly<Record<string, Chart.Model>>
	initChart: Chart.Model
	theme: ThemeColors | null
	runtime: ChartRuntime
	timeZone: string
	onOpenInstall: M
	onChart: (metric: PodMetric, message: Chart.Message) => M
	onLinkedCursor: (message: LinkedCursorMessage) => M
	/** Try again on a failed chart. */
	onRetry: M
}>

/** All pod metrics stacked in one linked-cursor, drag-to-zoom panel. */
export const MetricsArea = <M>(h: Html.H<M>, inputs: MetricsAreaInputs<M>) =>
	StackedMetricsPanel(h, {
		idPrefix: "pod",
		emptyGuide: InfraNoDataGuide(h, {
			target: { kind: "pod", podName: inputs.podName, namespace: inputs.namespace },
			timeSearch: inputs.timeSearch,
			onOpenInstall: inputs.onOpenInstall,
		}),
		strips: Arr.map(POD_METRIC_STRIPS, (strip) => ({
			...strip,
			seriesLabel: POD_METRIC_LABELS.get(strip.metric) ?? strip.metric,
			series: inputs.series[strip.metric],
			absolute: podAbsolute(strip.metric, inputs.summary),
			showThreshold: Str.startsWith("cpu_")(strip.metric) || Str.startsWith("memory_")(strip.metric),
			exploreHref: metricExplorerHref({
				metricName: strip.metricName,
				attributes: [
					["k8s.pod.name", inputs.podName],
					["k8s.namespace.name", inputs.namespace],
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

const ContainerRow = <M>(h: Html.H<M>, row: RestartRow) =>
	HStack(h, {
		gap: "4",
		align: "center",
		className: "border-b border-border-subtle px-4 py-3 last:border-0",
	})
		.key(row.containerName)
		.children(
			h.span
				.class("w-0 min-w-52 flex-1 truncate font-mono text-xs text-foreground")
				.children(row.containerName || EMPTY_VALUE),
			h.span
				.class(
					cn(
						"w-24 text-right text-xs tabular-nums",
						TONE_TEXT[restartTone(row.restarts, row.lastTerminatedReason)],
					),
				)
				.children(String(row.restarts)),
			h.span
				.class("w-24 text-right text-xs tabular-nums text-muted-foreground")
				.children(String(row.totalRestarts)),
			h.span
				.class("w-40 truncate text-right text-xs text-muted-foreground")
				.children(row.lastTerminatedReason || EMPTY_VALUE),
		)

/** Per-container breakdown, shown once any container has restarted or terminated. */
export const ContainerRestarts = <M>(h: Html.H<M>, restarts: RestartsRead) => {
	const rows = valueOf(restarts) ?? []
	if (!Arr.some(rows, (row) => row.totalRestarts > 0 || row.lastTerminatedReason !== "")) return null
	return h.div.class("space-y-3").children(
		SectionHeading(h, { as: "h3", title: "Container restarts", hint: "most restarts first" }),
		DataTable(
			h,
			{ ariaLabel: "Container restarts" },
			[
				ColumnHead(h, { label: "Container", width: columnClass({ min: "52" }) }),
				ColumnHead(h, { label: "This window", align: "right", width: "w-24" }),
				ColumnHead(h, { label: "Total", align: "right", width: "w-24" }),
				ColumnHead(h, { label: "Last terminated", align: "right", width: "w-40" }),
			],
			Arr.map(rows, (row) => ContainerRow(h, row)),
		),
	)
}
