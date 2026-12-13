// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The CI tab's headline strip and its two charts (Effect UI). */
import type { CodeReviewCiAnalytics, CodeReviewCiTotals } from "@maple/domain/http"
import type { View } from "effect/ui"
import { EMPTY_VALUE, formatDuration, formatNumber, formatPercent } from "@maple/ui/lib/format"
import type * as Chart from "@maple/views/charts/chart"
import type { ThemeColors } from "@maple/views/charts/theme-colors"
import { AreaChart } from "@maple/views/kit/charts/AreaChart"
import { BarChart } from "@maple/views/kit/charts/BarChart"
import { Delta, relativeChange } from "@maple/views/kit/Delta"
import { Grid } from "@maple/views/kit/Grid"
import { Number as Num, Array as Arr } from "effect"
import { rateChange, successRate } from "../model/kit/ci-format"
import { bucketIso, formatSpan } from "../model/kit/code-review-format"
import { StatRail, StatRailItem } from "../../../kit/StatRail"
import { changeOf } from "../analytics/view-stats"
import { AnalyticsPanel, ChartFrame } from "../kit/AnalyticsPanel"
import { CiMessage as Msg, type CiModel, type CiMessage, type H, RESULT_SERIES } from "./def"

const durationOf = (ms: number | null) => (ms === null ? EMPTY_VALUE : formatDuration(ms))
const rateOf = (rate: number | null) => (rate === null ? EMPTY_VALUE : formatPercent(rate))
const points = (magnitude: number) => `${Num.multiply(magnitude, 100).toFixed(1)}pp`

/** The headline tiles' labels, in order; the loading skeleton shows them too. */
export const CI_HEADLINE_LABELS = {
	runs: "Runs",
	successRate: "Success rate",
	p50: "p50 run time",
	p95: "p95 run time",
	runnerWait: "Runner wait",
	ciTime: "CI time",
} as const

type Stat = Readonly<{
	label: string
	value: string
	delta: View.Content<CiMessage> | undefined
	hint?: string
}>

export const HeadlineStrip = (
	h: H,
	current: CodeReviewCiTotals,
	previous: CodeReviewCiTotals,
	windowLabel: string,
) => {
	const versus = `vs previous ${windowLabel}`
	const rate = successRate(current)
	const rateDelta = rateChange(rate, successRate(previous))
	const runsRatio = relativeChange(current.runs, previous.runs)
	const stats: ReadonlyArray<Stat> = [
		{
			label: CI_HEADLINE_LABELS.runs,
			value: formatNumber(current.runs),
			delta: runsRatio === null ? undefined : Delta(h, { ratio: runsRatio, muteWorse: true }),
		},
		{
			label: CI_HEADLINE_LABELS.successRate,
			value: rateOf(rate),
			delta: rateDelta === null ? undefined : Delta(h, { ratio: rateDelta, format: points }),
			hint: "Passed runs over passed and failed ones; cancelled runs are left out",
		},
		{
			label: CI_HEADLINE_LABELS.p50,
			value: durationOf(current.p50DurationMs),
			delta: changeOf(h, current.p50DurationMs, previous.p50DurationMs, true),
		},
		{
			label: CI_HEADLINE_LABELS.p95,
			value: durationOf(current.p95DurationMs),
			delta: changeOf(h, current.p95DurationMs, previous.p95DurationMs, true),
		},
		{
			label: CI_HEADLINE_LABELS.runnerWait,
			value: durationOf(current.p50QueueMs),
			delta: changeOf(h, current.p50QueueMs, previous.p50QueueMs, true),
			hint: "Median time a job waited for a runner to pick it up",
		},
		{
			label: CI_HEADLINE_LABELS.ciTime,
			value: formatSpan(Num.divideUnsafe(current.totalDurationMs, 1000)),
			delta: changeOf(h, current.totalDurationMs, previous.totalDurationMs, true),
			hint: "Wall-clock time of every run added up",
		},
	]
	return StatRail(h, { columns: 3, className: "xl:grid-cols-6" }).children(
		Arr.map(stats, (stat) =>
			h.div
				.key(stat.label)
				.attrs({ title: stat.hint })
				.children(
					StatRailItem(h, {
						compact: true,
						eyebrow: stat.label,
						value: stat.value,
						delta: stat.delta,
						// No previous runs: an older period the tables no longer hold, or a new workflow.
						subline: previous.runs === 0 ? undefined : versus,
					}),
				),
		),
	)
}

/** What both charts draw with: the theme, the clock and the zone. */
export type ChartEnv = Readonly<{ theme: ThemeColors; nowMs: number; timeZone: string }>

const onChart = (chart: "runs" | "duration") => (message: Chart.Message) =>
	Msg.GotChartMessage({ chart, message })

export const ChartsRow = (h: H, model: CiModel, analytics: CodeReviewCiAnalytics, env: ChartEnv) => {
	const isEmpty = analytics.current.runs === 0
	const runRows = Arr.map(analytics.series, (point) => ({
		bucket: bucketIso(point.bucket),
		[RESULT_SERIES.succeeded]: point.succeeded,
		[RESULT_SERIES.failed]: point.failed,
		[RESULT_SERIES.cancelled]: point.cancelled,
	}))
	const durationRows = Arr.map(analytics.series, (point) => ({
		bucket: bucketIso(point.bucket),
		p50: point.p50DurationMs ?? "",
		p95: point.p95DurationMs ?? "",
	}))
	return Grid(h, { lg: 2, gap: "6" }).children(
		AnalyticsPanel(h, { title: "Runs by result" }, [
			ChartFrame(h, isEmpty, () =>
				BarChart(h, {
					model: model.runsChart,
					onMessage: onChart("runs"),
					chartId: "code-review-ci-runs",
					data: runRows,
					stacked: true,
					className: "h-full w-full",
					...env,
				}),
			),
		]),
		AnalyticsPanel(h, { title: "Run time" }, [
			ChartFrame(h, isEmpty, () =>
				AreaChart(h, {
					model: model.durationChart,
					onMessage: onChart("duration"),
					chartId: "code-review-ci-duration",
					mark: "line",
					data: durationRows,
					unit: "duration_ms",
					className: "h-full w-full",
					...env,
				}),
			),
		]),
	)
}
