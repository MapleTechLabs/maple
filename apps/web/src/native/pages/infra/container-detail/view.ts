// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The container detail's body (Effect UI), as `page/infra/containers/detail/view`. */
import { formatBytes, formatNumber, formatPercent } from "@maple/ui/lib/format"
import type { ChartRuntime } from "@maple/views/charts/chart-runtime"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Button, LinkButton } from "@maple/views/kit/Button"
import type { ThemeColors } from "@maple/views/kit/charts/ChartEnv"
import type * as Chart from "@maple/views/kit/charts/Chart"
import { DetailRailMetaRow } from "@maple/views/kit/DetailRail"
import { EmptyMessage } from "@maple/views/kit/Empty"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { SegmentedSelect } from "@maple/views/kit/SegmentedSelect"
import { HStack } from "@maple/views/kit/Stack"
import { formatSeconds } from "@maple/views/lib/infra-chart-units"
import { AsyncResult } from "effect/reactivity"
import { absoluteOf, formatBytesUsedOfTotal, severityLevel } from "../kit/format"
import { canWidenTimeRange } from "../../../model/kit/time-controls"
import { AppRoute, hrefOf } from "../../../../route"
import { K8sChart, type SeriesRead } from "../../../kit/InfraCharts"
import { ResourceAttributesCard, ResourceAttributesCardSkeleton } from "../../../kit/InfraDetailParts"
import { StatRail, StatRailItem, StatRailLoading } from "../../../kit/StatRail"
import type { ContainerMetric, ContainerSummary } from "../../../queries/infra"
import { failureOf, valueOf } from "../kit/results"
import { ContainerDetailMessage as Msg, type H } from "./ContainerDetailPage"

type Summary = NonNullable<ContainerSummary>
type SummaryRead = AsyncResult.AsyncResult<ContainerSummary, LoadFailure>

const DEFAULT_PRESET = "1h"

const METRIC_TABS: ReadonlyArray<Readonly<{ value: ContainerMetric; label: string }>> = [
	{ value: "cpu", label: "CPU %" },
	{ value: "memory_percent", label: "Mem / limit" },
	{ value: "memory_bytes", label: "Memory" },
	{ value: "network", label: "Network I/O" },
	{ value: "disk_io", label: "Block I/O" },
]

const METRIC_LABELS = new Map<ContainerMetric, string>([
	["cpu", "CPU"],
	["memory_percent", "Memory / limit"],
	["memory_bytes", "Memory usage"],
	["network", "Network I/O"],
	["disk_io", "Block I/O"],
])

const Rail = (h: H, summary: Summary) =>
	ResourceAttributesCard(h).children(
		DetailRailMetaRow(h, { label: "container.name", value: summary.containerName }),
		DetailRailMetaRow(h, { label: "container.id", value: summary.containerId }),
		DetailRailMetaRow(h, { label: "container.image.name", value: summary.imageName }),
		DetailRailMetaRow(h, { label: "container.runtime", value: summary.runtime }),
		DetailRailMetaRow(h, { label: "host.name", value: summary.hostName }),
		DetailRailMetaRow(h, { label: "compose.project", value: summary.composeProject }),
		DetailRailMetaRow(h, { label: "compose.service", value: summary.composeService }),
	)

/** The attributes rail: its skeleton while loading, nothing once the summary failed or is empty. */
export const RightPanel = (h: H, summary: SummaryRead) => {
	const value = valueOf(summary)
	if (value !== null) return Rail(h, value)
	return failureOf(summary) === null && !AsyncResult.isSuccess(summary)
		? ResourceAttributesCardSkeleton(h)
		: undefined
}

const Stats = (h: H, summary: Summary) =>
	StatRail(h).children(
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
	EmptyMessage(h, { dashed: true, className: "flex flex-col items-center gap-3 py-12" }).children(
		h.p.children(
			"This container sent no metrics in this window. It may have stopped earlier: try a wider range, or go back to the containers list.",
		),
		HStack(h, { gap: "2", justify: "center", wrap: true }).children(
			canWidenTimeRange(search, DEFAULT_PRESET) &&
				Button(h, { variant: "outline", size: "sm" }, ["Show last 7 days"]).on(
					"click",
					Msg.ClickedWidenRange(),
				),
			LinkButton(
				h,
				{ variant: "outline", size: "sm", href: hrefOf(AppRoute.InfraContainers({ search: {} })) },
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
	if (!AsyncResult.isSuccess(summary)) return StatRailLoading(h, 5)
	return summary.value === null ? NoData(h, search) : Stats(h, summary.value)
}

export type MetricAreaInputs = Readonly<{
	metric: ContainerMetric
	/** The container's summary, for the memory limit its percent chart divides by. */
	summary: Summary | null
	series: SeriesRead
	chart: Chart.Model
	theme: ThemeColors | null
	runtime: ChartRuntime
	timeZone: string
}>

/** The metric tabs and the selected metric's chart. */
export const MetricArea = (h: H, inputs: MetricAreaInputs) => {
	const metric = inputs.metric
	return h.div.class("space-y-3").children(
		SegmentedSelect(h, {
			size: "xs",
			options: METRIC_TABS,
			value: metric,
			onChange: (value) => Msg.ClickedMetric({ metric: value }),
			ariaLabel: "Metric",
		}),
		K8sChart(h, {
			model: inputs.chart,
			onMessage: (message) => Msg.GotChartMessage({ metric, message }),
			series: inputs.series,
			chartId: `container-${metric}`,
			seriesLabel: METRIC_LABELS.get(metric) ?? metric,
			// Memory only: docker's CPU percent is not a share of a core count on every runtime.
			absolute:
				metric === "memory_percent"
					? absoluteOf("bytes", inputs.summary?.memoryLimitBytes)
					: undefined,
			showThreshold: metric === "cpu" || metric === "memory_percent",
			theme: inputs.theme,
			runtime: inputs.runtime,
			timeZone: inputs.timeZone,
		}),
	)
}
