/** The response time chart with its availability strip, and the HTTP phase breakdown. */
import { displayStatus } from "../../../kit/uptime/derive"
import { VStack } from "@maple/views/kit/Stack"
import { refreshingClass } from "@maple/ui/lib/refreshing"
import { medianOf } from "@maple/ui/lib/number"
import { toEpochMs } from "@maple/ui/lib/time-format"
import { cn } from "@maple/ui/lib/utils"
import { ChartSpec } from "@maple/views/charts/chart-spec"
import { LATENCY_SERIES } from "@maple/views/charts/fixed-metric-series"
import { stackedBreakdown } from "@maple/views/charts/stacked-breakdown-chart"
import { resolveColor } from "@maple/views/charts/theme-colors"
import { ChartSkeleton } from "@maple/views/kit/ChartSkeleton"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { BucketTooltipOf } from "@maple/views/kit/charts/BucketTooltip"
import { FixedMetricChart } from "@maple/views/kit/charts/FixedMetricChart"
import { FixedMetricLegend } from "@maple/views/kit/charts/FixedMetricLegend"
import { PlotFrame } from "@maple/views/kit/charts/PlotFrame"
import { Panel, PanelHeader } from "@maple/views/kit/Panel"
import { SegmentedSelect } from "@maple/views/kit/SegmentedSelect"
import { chartFrameClass } from "@maple/views/kit/chart-frame.helpers"
import { styleText } from "@maple/views/kit/style-text"
import { Number as Num, DateTime, Array as Arr, Order, Record as Rec } from "effect"
import { checkHealth } from "../../../kit/uptime/derive"
import { CHECK_HEALTH_FILL } from "../../../kit/uptime/view"
import { UptimePanelBody } from "../../../kit/UptimeParts"
import { PHASES } from "./def"
import { UptimeMonitorMessage as Msg } from "./messages"
import type { CheckPoint, CheckStats, PhasePoint, UptimeWindow } from "./stats"
import {
	type ChartContext,
	ChartNote,
	checkIntervalMs,
	type H,
	PartError,
	timeLabel,
	type UptimeView,
	WINDOW_LABEL,
} from "./view-shared"

/** The plot's insets in px, shared by every chart on the page so one instant sits at one x (`pl-16`, `pr-3`). */
export const PLOT_LEFT = 64
const PLOT_RIGHT = 12

const WINDOWS: ReadonlyArray<{ value: UptimeWindow; label: string }> = [
	{ value: "1h", label: "1h" },
	{ value: "24h", label: "24h" },
	{ value: "7d", label: "7d" },
]

/** Every chart spans the picked window, not just the buckets that hold data. */
const windowDomain = (stats: CheckStats): readonly [number, number] => [
	stats.windowStartMs,
	stats.windowEndMs,
]

/** The bucket width: the smallest gap between buckets, else the span from the only one to the window's end. */
const bucketStepMs = (points: ReadonlyArray<CheckPoint>, endMs: number): number => {
	const starts = Arr.map(points, (point) => toEpochMs(point.bucket))
	const gaps = Arr.flatMap(starts.slice(1), (start, index) => {
		const gap = Num.subtract(start, starts[index] ?? start)
		return gap > 0 ? [gap] : []
	})
	return gaps.length > 0
		? Num.ReducerMin.combineAll(gaps)
		: Num.ReducerMax.combine(1, Num.subtract(endMs, starts[0] ?? endMs))
}

/**
 * The latency rows: buckets that ran a check, with a null row where checks stopped for longer than
 * two check intervals, so the line breaks there instead of drawing latency nobody measured. A shorter
 * empty bucket (a check every 5 minutes on 1-minute buckets) stays joined: a null there would leave
 * each check a lone point the line never draws.
 */
export const chartRows = (stats: CheckStats, intervalMs: number) => {
	const stepMs = bucketStepMs(stats.points, stats.windowEndMs)
	const gapAfterMs = Num.multiply(2, Num.ReducerMax.combine(intervalMs, stepMs))
	return Arr.reduce<
		CheckPoint,
		{ rows: ReadonlyArray<Record<string, string | number | boolean | null>>; emptySinceMs: number | null }
	>(stats.points, { rows: [], emptySinceMs: null }, (acc, point) => {
		const atMs = toEpochMs(point.bucket)
		if (point.totalCount === 0) return { rows: acc.rows, emptySinceMs: acc.emptySinceMs ?? atMs }
		const broken =
			acc.rows.length > 0 &&
			acc.emptySinceMs !== null &&
			Num.subtract(atMs, acc.emptySinceMs) > gapAfterMs
		const gap = {
			bucket: DateTime.formatIso(DateTime.makeUnsafe(acc.emptySinceMs ?? atMs)),
			p50LatencyMs: null,
			p95LatencyMs: null,
			p99LatencyMs: null,
			partial: false,
		}
		const row = {
			bucket: point.bucket,
			p50LatencyMs: point.p50LatencyMs,
			p95LatencyMs: point.p95LatencyMs,
			p99LatencyMs: point.p99LatencyMs,
			partial: point.partial,
		}
		return { rows: [...acc.rows, ...(broken ? [gap] : []), row], emptySinceMs: null }
	}).rows
}

/** Where the response time line breaks: the buckets the breakdown leaves a gap at too. */
const breakBuckets = (stats: CheckStats, intervalMs: number): ReadonlyArray<string> =>
	Arr.flatMap(chartRows(stats, intervalMs), (row) =>
		row.p50LatencyMs === null && typeof row.bucket === "string" ? [row.bucket] : [],
	)

/** The median count of checks in a bucket that holds any. */
const checksPerBucket = (points: ReadonlyArray<CheckPoint>): number => {
	const counts = Arr.sort(
		Arr.filter(
			Arr.map(points, (point) => point.totalCount),
			(count) => count > 0,
		),
		Order.Number,
	)
	return counts[Math.floor(Num.divideUnsafe(counts.length, 2))] ?? 0
}

/**
 * The percentiles a bucket holds enough checks to tell apart: one check is just its duration, and
 * P99 of a few dozen checks is their slowest one, the same line as P95.
 */
export const percentileSeries = (points: ReadonlyArray<CheckPoint>) => {
	const perBucket = checksPerBucket(points)
	const shown = Arr.filter(LATENCY_SERIES, (entry) =>
		perBucket <= 1 ? entry.key === "p50LatencyMs" : perBucket < 50 ? entry.key !== "p99LatencyMs" : true,
	)
	return Arr.map(shown, (entry) => ({ ...entry, label: perBucket <= 1 ? "Response time" : entry.label }))
}

const LatencyChart = (h: H, v: UptimeView, stats: CheckStats, context: ChartContext) => {
	const series = percentileSeries(stats.points)
	return FixedMetricChart(h, {
		model: v.model.chart,
		onMessage: (message) => Msg.GotChartMessage({ message }),
		chartId: "uptime-latency",
		ariaLabel: "Response time percentiles",
		spec: ChartSpec.FixedMetric({
			chart: "Latency",
			marginLeft: PLOT_LEFT,
			marginRight: PLOT_RIGHT,
			xDomainMs: [...windowDomain(stats)],
			latencySeries: Arr.map(series, ({ key, label }) => ({ key, label })),
			rows: chartRows(stats, checkIntervalMs(v)),
			colors: {
				border: resolveColor(context.theme, "--border"),
				background: resolveColor(context.theme, "--background"),
				...Rec.fromEntries(
					Arr.map(LATENCY_SERIES, (entry) => [entry.key, resolveColor(context.theme, entry.token)]),
				),
			},
			perSecond: false,
			timeZone: context.timeZone,
			nowMs: context.nowMs,
			gradientPrefix: "uptime-latency",
			showTooltip: true,
		}),
		className: chartFrameClass("fill"),
		legend: FixedMetricLegend(
			h,
			Arr.map(series, (entry) => ({
				key: entry.key,
				label: entry.label,
				color: resolveColor(context.theme, entry.token),
			})),
		),
	})
}

/** Where a time sits on the plot, as a 0 to 1 share of its width. */
export const xShare = (ms: number, startMs: number, endMs: number): number =>
	Num.divideUnsafe(Num.subtract(ms, startMs), Num.ReducerMax.combine(1, Num.subtract(endMs, startMs)))

/**
 * One segment per bucket under the chart, placed by its time on the same window as the chart: the
 * warehouse trims empty leading buckets, so counting segments would stretch them across the window.
 * Filled by `checkHealth` against the window's median p95.
 */
const AvailabilityStrip = (h: H, stats: CheckStats, timeZone: string) => {
	const { windowStartMs: startMs, windowEndMs: endMs } = stats
	const stepMs = bucketStepMs(stats.points, endMs)
	const medianMs = medianOf(
		Arr.flatMap(stats.points, (point) => (point.totalCount === 0 ? [] : [point.p95LatencyMs])),
	)
	return h.div.attrs({ class: "h-2 pr-3 pl-16", "aria-hidden": "true" }).children(
		h.div.class("relative h-full").children(
			Arr.map(stats.points, (point) => {
				const at = toEpochMs(point.bucket)
				const left = Num.ReducerMax.combine(0, xShare(at, startMs, endMs))
				const right = Num.ReducerMin.combine(1, xShare(Num.sum(at, stepMs), startMs, endMs))
				const failed = Num.round(Num.multiply(point.errorRate, point.totalCount), 0)
				const health = checkHealth(
					{ total: point.totalCount, failed, latencyMs: point.p95LatencyMs },
					medianMs,
				)
				const when = timeLabel(stats.window, point.bucket, timeZone)
				return h.span
					.key(point.bucket)
					.attrs({
						title:
							point.totalCount === 0
								? `${when}: no checks`
								: `${when}: ${point.totalCount} checks, ${failed} failed${health === "slow" ? ", slow" : ""}`,
						class: cn("absolute inset-y-0 rounded-2xs", CHECK_HEALTH_FILL[health]),
					})
					.attr(
						"style",
						styleText({
							left: `${Num.multiply(left, 100)}%`,
							width: `max(1px, calc(${Num.multiply(Num.subtract(right, left), 100).toFixed(4)}% - 1px))`,
						}),
					)
			}),
		),
	)
}

const Busy = (h: H, v: UptimeView) =>
	VStack(h, { gap: "2", className: refreshingClass(v.isStatsRefreshing) }).attrs({
		"aria-busy": v.isStatsRefreshing ? "true" : undefined,
	})

/** P50, P95 and P99 over the picked window, from the monitor's check spans. */
export const ResponseTimePanel = (h: H, v: UptimeView) => {
	const skeleton = () => h.div.class("h-56").children(ChartSkeleton(h, "line"))
	const body = (() => {
		switch (v.stats._tag) {
			case "Failed":
				return ErrorState(h, {
					failure: v.stats.failure,
					title: "Couldn't load response times",
					onRetry: Msg.ClickedRetryStats(),
					className: "py-8",
				})
			case "Loading":
				return skeleton()
			case "Loaded": {
				const { stats } = v.stats
				if (stats.checks === 0)
					return ChartNote(
						h,
						`No checks in the ${WINDOW_LABEL[stats.window]}. ${
							displayStatus(v.monitor) === "paused"
								? "This monitor is paused."
								: "The next one runs shortly."
						}`,
					)
				if (v.isChartRuntimeFailed)
					return ChartNote(h, "The chart couldn't load. Reload the page to try again.")
				if (v.charts === null) return skeleton()
				return Busy(h, v).children(
					h.div.class("h-56").children(LatencyChart(h, v, stats, v.charts)),
					AvailabilityStrip(h, stats, v.charts.timeZone),
				)
			}
		}
	})()
	return Panel(h).children(
		PanelHeader(h, {
			title: "Response time",
			action: SegmentedSelect(h, {
				ariaLabel: "Window",
				size: "xs",
				value: v.model.window,
				onChange: (window) => Msg.PickedWindow({ window }),
				options: WINDOWS,
			}),
		}),
		UptimePanelBody(h).children(body),
	)
}

/** Buckets whose checks got no response to time (all failed early, or predate phases): zeros, not phases. */
const untimed = (point: PhasePoint): boolean => point.timedChecks === 0

/**
 * The breakdown's long rows (one per bucket and phase, labelled for the tooltip and legend) and its
 * breaks: where checks stopped, and where checks ran but none was timed.
 */
export const phaseSeries = (stats: CheckStats, intervalMs: number) => ({
	rows: Arr.flatMap(
		Arr.filter(stats.phases, (point: PhasePoint) => !untimed(point)),
		(point: PhasePoint) =>
			Arr.map(PHASES, (phase) => ({
				bucket: point.bucket,
				attributeValue: phase.label,
				value: point[phase.key],
			})),
	),
	breaks: [
		...breakBuckets(stats, intervalMs),
		...Arr.map(Arr.filter(stats.phases, untimed), (point) => point.bucket),
	],
})

const PhaseChart = (h: H, v: UptimeView, stats: CheckStats, context: ChartContext) => {
	const series = phaseSeries(stats, checkIntervalMs(v))
	const built = stackedBreakdown({
		rows: series.rows,
		colors: Rec.fromEntries(Arr.map(PHASES, (phase) => [phase.label, `var(${phase.token})`])),
		order: Arr.map(PHASES, (phase) => phase.label),
		theme: context.theme,
		timeZone: context.timeZone,
		gradientPrefix: "uptime-phases",
		unit: "duration_ms",
		showTotal: true,
		xDomainMs: windowDomain(stats),
		marginLeft: PLOT_LEFT,
		breaks: series.breaks,
	})
	return h.div.class("h-56").children(
		PlotFrame(h, {
			chartId: "uptime-phases",
			spec: built.spec,
			ariaLabel: "Response time breakdown by phase",
			className: chartFrameClass("fill"),
			legend: FixedMetricLegend(
				h,
				Arr.map(PHASES, (phase) => ({
					key: phase.key,
					label: phase.label,
					color: resolveColor(context.theme, phase.token),
				})),
			),
			onMessage: (message) => Msg.GotPhaseChartMessage({ message }),
			tooltipBody: BucketTooltipOf(h, v.model.phaseChart.tooltip),
		}),
	)
}

/** HTTP monitors: where each check's time went, averaged per bucket over the picked window. */
export const PhaseBreakdownPanel = (h: H, v: UptimeView) => {
	const skeleton = () => h.div.class("h-56").children(ChartSkeleton(h, "area"))
	const body = (() => {
		switch (v.stats._tag) {
			case "Failed":
				return ErrorState(h, {
					failure: v.stats.failure,
					title: "Couldn't load the breakdown",
					onRetry: Msg.ClickedRetryStats(),
					className: "py-8",
				})
			case "Loading":
				return skeleton()
			case "Loaded": {
				const { stats } = v.stats
				if (stats.phasesFailed) return PartError(h, "Couldn't load the breakdown", "py-16")
				if (Arr.every(stats.phases, untimed))
					return ChartNote(
						h,
						`No timed checks in the ${WINDOW_LABEL[stats.window]}. Newer checks record each phase.`,
					)
				if (v.isChartRuntimeFailed)
					return ChartNote(h, "The chart couldn't load. Reload the page to try again.")
				if (v.charts === null) return skeleton()
				return PhaseChart(h, v, stats, v.charts)
			}
		}
	})()
	return Panel(h)
		.attr("aria-label", "Response time breakdown")
		.children(PanelHeader(h, { title: "Response time breakdown" }), UptimePanelBody(h).children(body))
}
