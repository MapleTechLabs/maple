// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The pod detail's body (Effect UI), as `page/infra/kubernetes/pod/view` and `pod-restarts-view`. */
import type { Html } from "@effect/ui/html"
import { EMPTY_VALUE, formatPercent } from "@maple/ui/lib/format"
import { TONE_TEXT } from "@maple/ui/lib/tone"
import { cn } from "@maple/ui/lib/utils"
import type { ChartRuntime } from "@maple/views/charts/chart-runtime"
import type { LoadFailure } from "@maple/views/data/load-failure"
import type * as Chart from "@maple/views/kit/charts/Chart"
import type { ThemeColors } from "@maple/views/kit/charts/ChartEnv"
import { columnClass } from "@maple/views/kit/Column"
import { DetailRailMetaRow } from "@maple/views/kit/DetailRail"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { SegmentedSelect } from "@maple/views/kit/SegmentedSelect"
import { HStack } from "@maple/views/kit/Stack"
import { Array as Arr, String as Str } from "effect"
import { AsyncResult } from "effect/reactivity"
import { podAbsolute, podShareFigures, severityLevel } from "../kit/format"
import { restartTone, summarizePodRestarts } from "../../../model/infra/kubernetes/pod-restarts"
import { ColumnHead, DataTable } from "../../../kit/DataTable"
import { K8sChart, type SeriesRead } from "../../../kit/InfraCharts"
import {
	NoMetricsMessage,
	ResourceAttributesCard,
	ResourceAttributesCardSkeleton,
} from "../../../kit/InfraDetailParts"
import { SectionHeading } from "../../../kit/SectionHeading"
import { StatRail, StatRailItem, StatRailItemSkeleton, StatRailLoading } from "../../../kit/StatRail"
import {
	POD_METRIC_LABELS,
	type PodMetric,
	type PodSummary,
	type RestartRow,
} from "../../../queries/kubernetes"
import { failureOf, valueOf } from "../kit/results"

type Summary = NonNullable<PodSummary>
type SummaryRead = AsyncResult.AsyncResult<PodSummary, LoadFailure>
type RestartsRead = AsyncResult.AsyncResult<ReadonlyArray<RestartRow>, LoadFailure>

const METRIC_OPTIONS: ReadonlyArray<Readonly<{ value: PodMetric; label: string }>> = [
	{ value: "cpu_usage", label: "CPU cores" },
	{ value: "cpu_limit", label: "CPU / limit" },
	{ value: "cpu_request", label: "CPU / request" },
	{ value: "memory_limit", label: "Mem / limit" },
	{ value: "memory_request", label: "Mem / request" },
]

/** The attributes rail; its skeleton while loading, nothing once the read failed or is empty. */
export const RightPanel = <M>(h: Html.H<M>, summary: SummaryRead) => {
	const value = valueOf(summary)
	if (value !== null)
		return ResourceAttributesCard(h).children(
			DetailRailMetaRow(h, { label: "k8s.pod.name", value: value.podName }),
			DetailRailMetaRow(h, { label: "k8s.namespace.name", value: value.namespace }),
			DetailRailMetaRow(h, { label: "k8s.node.name", value: value.nodeName }),
			DetailRailMetaRow(h, { label: "k8s.pod.uid", value: value.podUid }),
			DetailRailMetaRow(h, { label: "k8s.pod.qos_class", value: value.qosClass }),
			DetailRailMetaRow(h, { label: "k8s.deployment.name", value: value.deploymentName }),
			DetailRailMetaRow(h, { label: "k8s.statefulset.name", value: value.statefulsetName }),
			DetailRailMetaRow(h, { label: "k8s.daemonset.name", value: value.daemonsetName }),
			DetailRailMetaRow(h, { label: "k8s.pod.start_time", value: value.podStartTime }),
		)
	return failureOf(summary) === null && !AsyncResult.isSuccess(summary)
		? ResourceAttributesCardSkeleton(h)
		: undefined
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
		subline: reason ? `Last terminated: ${reason}` : undefined,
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

export type MetricAreaInputs<M> = Readonly<{
	metric: PodMetric
	series: SeriesRead
	/** The pod's summary, for the limit or request a share chart divides by. */
	summary: Summary | null
	chart: Chart.Model
	theme: ThemeColors | null
	runtime: ChartRuntime
	timeZone: string
	onMetric: (metric: PodMetric) => M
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
			chartId: `pod-${inputs.metric}`,
			seriesLabel: POD_METRIC_LABELS.get(inputs.metric) ?? inputs.metric,
			absolute: podAbsolute(inputs.metric, inputs.summary),
			showThreshold: Str.startsWith("cpu_")(inputs.metric) || Str.startsWith("memory_")(inputs.metric),
			theme: inputs.theme,
			runtime: inputs.runtime,
			timeZone: inputs.timeZone,
		}),
	)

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
