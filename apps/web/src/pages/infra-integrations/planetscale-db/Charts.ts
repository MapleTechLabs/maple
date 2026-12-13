// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The database's five gauges: storage on top, then connections, CPU, memory and replica lag. */
import type { Html } from "effect/ui/html"
import { refreshingClass } from "@maple/ui/lib/refreshing"
import { cn } from "@maple/ui/lib/utils"
import { Option } from "effect"
import type * as Chart from "@maple/views/charts/chart"
import type { ChartEventMarker } from "@maple/views/charts/event-marker-spec"
import type { ChartSpec } from "@maple/views/charts/chart-spec"
import { CHART_EMPTY_MESSAGE } from "@maple/views/charts/infra-metric-chart"
import { INFRA_CHART_TOKENS } from "@maple/views/charts/infra-metric-series"
import { Typography } from "@maple/views/kit/Typography"
import { METRIC_LABELS, type PlanetScaleMetric } from "@maple/views/charts/planetscale-metric-series"
import { resolveColor, type ThemeColors } from "@maple/views/charts/theme-colors"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { formatCpuCores, formatStorageBytes } from "@maple/ui/lib/format"
import { ChartLoading } from "@maple/views/kit/ChartState"
import { PlotBoxChart } from "@maple/views/kit/charts/PlotBoxChart"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Grid } from "@maple/views/kit/Grid"
import { HStack } from "@maple/views/kit/Stack"
import { Array as Arr, Record as Rec } from "effect"
import { AsyncResult } from "effect/reactivity"
import type { TimeseriesRow } from "../model/planetscale/data"
import { CHART_HEIGHT, ChartCard, ChartCardMessage } from "../../../kit/ChartCard"
import { ScopeChip } from "../../../kit/ScopeChip"

const METRIC_COLORS = {
	connectionsAvg: "--chart-1",
	cpuMaxPercent: "--chart-2",
	memMaxPercent: "--chart-3",
	storageUsedPercent: "--chart-5",
	replicaLagMaxSeconds: "--chart-4",
} as const satisfies Record<PlanetScaleMetric, string>

export const CHART_TOKENS = [
	"--border",
	"--background",
	"--muted-foreground",
	"--severity-warn",
	"--severity-error",
	...Rec.values(METRIC_COLORS),
	// The usage section's infra charts (./Usage) resolve their series colours from these.
	...INFRA_CHART_TOKENS,
]

const LEAD: PlanetScaleMetric = "storageUsedPercent"
const GRID: ReadonlyArray<PlanetScaleMetric> = [
	"connectionsAvg",
	"cpuMaxPercent",
	"memMaxPercent",
	"replicaLagMaxSeconds",
]

export const CHART_SCOPE_EXPLANATION = "Every branch in this database, combined."
export const FALLBACK_EXPLANATION = {
	chart: "PlanetScale reports these gauges per branch, but the history endpoint answers one branch or the whole database, so this shows every branch combined.",
	insights:
		"PlanetScale's Query Insights API answers one branch at a time, so this shows the resolved branch only.",
} as const

/** What a surface is scoped to; the explanations' trigger ids are `${idPrefix}-all` and `${idPrefix}-fallback`. */
export const BranchScope = <M>(
	h: Html.H<M>,
	options: Readonly<{
		selected: ReadonlyArray<string>
		resolved?: string | null
		surface: "chart" | "insights"
		idPrefix: string
	}>,
) => {
	if (options.selected.length === 0)
		return ScopeChip(h, {
			tone: "muted",
			explanation: { id: `${options.idPrefix}-all`, text: CHART_SCOPE_EXPLANATION },
		}).children("all branches")
	if (options.selected.length === 1) return ScopeChip(h, {}).children(options.selected[0] ?? "")
	const extra = options.selected.length - 2
	return HStack(h, { gap: "1", align: "center", wrap: true, as: "span" }).children(
		ScopeChip(h, {}).children(Arr.join(options.selected.slice(0, 2), ", "), extra > 0 && ` +${extra}`),
		ScopeChip(h, {
			tone: "muted",
			explanation: {
				id: `${options.idPrefix}-fallback`,
				text: FALLBACK_EXPLANATION[options.surface === "chart" ? "chart" : "insights"],
			},
		}).children(
			options.surface === "chart"
				? "showing all branches"
				: `showing ${options.resolved ?? "the default branch"}`,
		),
	)
}

const LoadingCard = <M>(h: Html.H<M>, metric: PlanetScaleMetric) =>
	ChartCard(h, { title: METRIC_LABELS[metric] }, [
		ChartLoading(h, { variant: "line", height: CHART_HEIGHT, className: "px-3 pt-2 pb-3" }),
	])

export type ChartsOptions<M> = Readonly<{
	timeseries: AsyncResult.AsyncResult<ReadonlyArray<TimeseriesRow>, LoadFailure>
	/** `null` until the chart library and the theme colours are in. */
	theme: ThemeColors | null
	charts: Readonly<Record<string, Chart.Model>>
	initChart: Chart.Model
	onChart: (chartId: string, message: Chart.Message) => M
	onRetry: M
	timeZone: string
	markers: ReadonlyArray<ChartEventMarker>
	emptyMessage: string | undefined
	selected: ReadonlyArray<string>
}>

const MetricCard = <M>(
	h: Html.H<M>,
	options: ChartsOptions<M>,
	metric: PlanetScaleMetric,
	buckets: ReadonlyArray<TimeseriesRow>,
	theme: ThemeColors,
	isWaiting: boolean,
) => {
	const points = Arr.map(buckets, (row) => ({ bucket: row.bucket, value: row[metric] }))
	const hasValues = Arr.some(points, (point) => point.value !== null)
	// The absolute figure that rides beside the percent in the tooltip. PlanetScale serves
	// no CPU-cores metric, so CPU stays percent-only; memory's bytes are its RSS, storage's
	// are the used bytes. On multi-branch databases the percent is the worst branch while
	// the bytes are summed over branches - exact for the single-branch databases here.
	const absoluteValues =
		metric === "storageUsedPercent"
			? Arr.map(buckets, (row) => row.storageUsedBytes)
			: metric === "memMaxPercent"
				? Arr.map(buckets, (row) => row.memRssBytes)
				: metric === "cpuMaxPercent"
					? Arr.map(buckets, (row) => row.clusterCpuCores)
					: null
	const gaugeSpec: Extract<ChartSpec, { readonly _tag: "PlanetScaleMetric" }> = {
		_tag: "PlanetScaleMetric",
		metric,
		points,
		absoluteValues: absoluteValues ?? null,
		colors: {
			[metric]: resolveColor(theme, METRIC_COLORS[metric]),
			border: resolveColor(theme, "--border"),
			background: resolveColor(theme, "--background"),
		},
		markers: options.markers,
		markerColors: {
			neutral: resolveColor(theme, "--muted-foreground"),
			warn: resolveColor(theme, "--severity-warn"),
			crit: resolveColor(theme, "--severity-error"),
			label: resolveColor(theme, "--muted-foreground"),
		},
		timeZone: options.timeZone,
	}

	return ChartCard(
		h,
		{
			title: METRIC_LABELS[metric],
			scope: BranchScope(h, {
				selected: options.selected,
				surface: "chart",
				idPrefix: `ps-chart-${metric}`,
			}),
			className: cn(refreshingClass(isWaiting)),
		},
		[
			hasValues
				? PlotBoxChart(h, {
						model: options.charts[metric] ?? options.initChart,
						onMessage: (message) => options.onChart(metric, message),
						chartId: `planetscale-${metric}`,
						ariaLabel: METRIC_LABELS[metric],
						height: CHART_HEIGHT,
						spec: gaugeSpec,
					})
				: ChartCardMessage(h, options.emptyMessage ?? CHART_EMPTY_MESSAGE),
		],
	)
}

const ChartGrid = <M>(h: Html.H<M>, cards: ReadonlyArray<ReturnType<typeof LoadingCard<M>>>) =>
	h.div
		.class("space-y-4")
		.children(cards[0], Grid(h, { cols: 1, lg: 2, gap: "4" }).children(...cards.slice(1)))

const LoadingCharts = <M>(h: Html.H<M>) =>
	ChartGrid(
		h,
		Arr.map([LEAD, ...GRID], (metric) => LoadingCard(h, metric)),
	)

/** The instance line: which SKU the branch runs, so the percentages have a denominator. */
const instanceLine = <M>(h: Html.H<M>, buckets: ReadonlyArray<TimeseriesRow>) => {
	const latest = Arr.findLast(buckets, (row) => row.clusterSamples > 0)
	if (Option.isNone(latest) || latest.value.clusterName === null) return []
	const parts = [latest.value.clusterName]
	if (latest.value.clusterCpuCores !== null) {
		parts.push(`${formatCpuCores(latest.value.clusterCpuCores)} vCPU`)
	}
	if (latest.value.clusterRamBytes !== null) {
		parts.push(`${formatStorageBytes(latest.value.clusterRamBytes)} RAM`)
	}
	return [
		Typography(h, { size: "2xs", tone: "faint", mono: true }).children(
			`Instance ${Arr.join(parts, " · ")}`,
		),
	]
}

/** The chart section: skeletons until the series and the chart runtime are in, then the five cards. */
export const ChartsSection = <M>(h: Html.H<M>, options: ChartsOptions<M>) => {
	const theme = options.theme
	const cards = (buckets: ReadonlyArray<TimeseriesRow>, isWaiting: boolean) => {
		if (theme === null) return LoadingCharts(h)
		return [
			...instanceLine(h, buckets),
			ChartGrid(
				h,
				Arr.map([LEAD, ...GRID], (metric) =>
					MetricCard(h, options, metric, buckets, theme, isWaiting),
				),
			),
		]
	}
	const failed = (failure: LoadFailure) =>
		ErrorState(h, { failure, title: "Couldn't load database metrics", onRetry: options.onRetry })
	// A failed refetch shows the failure, as the Foldkit page did (no stale charts).
	return AsyncResult.matchWithError(options.timeseries, {
		onInitial: () => LoadingCharts(h),
		onError: failed,
		onDefect: (defect) => failed(toLoadFailure(defect)),
		onSuccess: ({ value, waiting }) => cards(value, waiting),
	})
}
