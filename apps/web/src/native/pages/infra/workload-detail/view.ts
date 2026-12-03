// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The workload detail's body (Effect UI), as `page/infra/kubernetes/workload/view`. */
import type { Html } from "@effect/ui/html"
import { EMPTY_VALUE, formatPercent } from "@maple/ui/lib/format"
import type { ChartRuntime } from "@maple/views/charts/chart-runtime"
import type { LoadFailure } from "@maple/views/data/load-failure"
import type * as Chart from "@maple/views/kit/charts/Chart"
import type { ThemeColors } from "@maple/views/kit/charts/ChartEnv"
import { DetailRailMetaRow } from "@maple/views/kit/DetailRail"
import { EmptyMessage } from "@maple/views/kit/Empty"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Label } from "@maple/views/kit/Label"
import { SegmentedSelect } from "@maple/views/kit/SegmentedSelect"
import { HStack } from "@maple/views/kit/Stack"
import { SwitchControl } from "@maple/views/kit/Switch"
import { Option } from "effect"
import { AsyncResult } from "effect/reactivity"
import {
	absoluteOf,
	formatBytesUsedOfTotal,
	formatCoresUsedOfLimit,
	formatShareOfLimit,
	severityLevel,
} from "../kit/format"
import type { ChartAbsolute } from "@maple/views/lib/infra-chart-units"
import type { TimeSearch } from "../../../model/kit/view-tabs"
import { K8sChart, type SeriesRead } from "../../../kit/InfraCharts"
import {
	NoMetricsMessage,
	ResourceAttributesCard,
	ResourceAttributesCardSkeleton,
} from "../../../kit/InfraDetailParts"
import { SectionHeading } from "../../../kit/SectionHeading"
import { StatRail, StatRailItem, StatRailLoading } from "../../../kit/StatRail"
import type { PodsPage, WorkloadKind, WorkloadMetric, WorkloadSummary } from "../../../queries/kubernetes"
import { PodTable, PodTableLoading } from "../kit/PodTable"
import { failureOf, valueOf } from "../kit/results"

type Summary = NonNullable<WorkloadSummary>
type SummaryRead = AsyncResult.AsyncResult<WorkloadSummary, LoadFailure>

const METRIC_OPTIONS: ReadonlyArray<Readonly<{ value: WorkloadMetric; label: string }>> = [
	{ value: "cpu_limit", label: "CPU / limit" },
	{ value: "memory_limit", label: "Mem / limit" },
	{ value: "cpu_usage", label: "CPU cores" },
]

const METRIC_LABELS = new Map<WorkloadMetric, string>([
	["cpu_usage", "CPU usage"],
	["cpu_limit", "CPU / limit"],
	["memory_limit", "Memory / limit"],
])

export const KIND_LABEL = new Map<WorkloadKind, string>([
	["deployment", "Deployment"],
	["statefulset", "StatefulSet"],
	["daemonset", "DaemonSet"],
	["job", "Job"],
])

/** The attributes rail; its skeleton while loading, nothing once the read failed or is empty. */
export const RightPanel = <M>(h: Html.H<M>, kind: WorkloadKind, summary: SummaryRead) => {
	const value = valueOf(summary)
	if (value !== null)
		return ResourceAttributesCard(h).children(
			DetailRailMetaRow(h, { label: "kind", value: KIND_LABEL.get(kind) }),
			DetailRailMetaRow(h, { label: `k8s.${kind}.name`, value: value.workloadName }),
			DetailRailMetaRow(h, { label: "k8s.namespace.name", value: value.namespace }),
			DetailRailMetaRow(h, { label: "pods", value: String(value.podCount) }),
		)
	return failureOf(summary) === null && !AsyncResult.isSuccess(summary)
		? ResourceAttributesCardSkeleton(h)
		: undefined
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
	metric: WorkloadMetric
	/** The workload's summary, for the one limit a share chart divides by. */
	summary: Summary | null
	groupByPod: boolean
	series: SeriesRead
	chart: Chart.Model
	theme: ThemeColors | null
	runtime: ChartRuntime
	timeZone: string
	onMetric: (metric: WorkloadMetric) => M
	onGroupByPod: (isChecked: boolean) => M
	onChart: (message: Chart.Message) => M
}>

/** The metric tabs, the per-pod switch and the selected metric's chart. */
export const ChartArea = <M>(h: Html.H<M>, inputs: ChartAreaInputs<M>) =>
	h.div.class("space-y-3").children(
		HStack(h, { gap: "3", justify: "between", wrap: true }).children(
			SegmentedSelect(h, {
				size: "xs",
				options: METRIC_OPTIONS,
				value: inputs.metric,
				onChange: inputs.onMetric,
				ariaLabel: "Metric",
			}),
			// The label wraps the switch's hidden input, so a click on the text toggles too.
			Label(h, { className: "cursor-pointer font-normal text-2xs text-muted-foreground sm:text-2xs" })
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
		),
		K8sChart(h, {
			model: inputs.chart,
			onMessage: inputs.onChart,
			series: inputs.series,
			chartId: `workload-${inputs.metric}`,
			seriesLabel: METRIC_LABELS.get(inputs.metric) ?? inputs.metric,
			absolute: workloadAbsolute(inputs.metric, inputs.summary),
			showThreshold: inputs.metric === "cpu_limit" || inputs.metric === "memory_limit",
			theme: inputs.theme,
			runtime: inputs.runtime,
			timeZone: inputs.timeZone,
		}),
	)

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
		.children(SectionHeading(h, { as: "h3", title: "Pods" }), PodsBody(h, inputs, pods))
