// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The SLO's figures and its two charts: budget left and SLI, hour by hour. */
import type * as Policy from "@maple/domain/policy"
import type { V2SloHistory, V2SloStatus } from "@maple/domain/http/v2"
import type { AlertDestinationRow, AlertIncidentRow } from "@maple/web-data/collections/alerts"
import type { Html } from "effect/ui/html"
import type { Tone } from "@maple/ui/lib/tone"
import type * as Chart from "@maple/views/charts/chart"
import type { TimeseriesAxisSpec } from "@maple/views/charts/chart-spec"
import { resolveColor, type ThemeColors } from "@maple/views/charts/theme-colors"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { ChartSkeleton } from "@maple/views/kit/ChartSkeleton"
import { AreaChart } from "@maple/views/kit/charts/AreaChart"
import { EmptyMessage } from "@maple/views/kit/Empty"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { PanelChartBody } from "@maple/views/kit/Panel"
import { Typography } from "@maple/views/kit/Typography"
import { chartFrameClass } from "@maple/views/kit/chart-frame.helpers"
import { Number as Num, Array as Arr } from "effect"
import {
	budgetToneOf,
	formatBudget,
	formatEvents,
	formatSli,
	formatTarget,
	formatWindow,
	hasNoData,
	isBudgetSpent,
	isSpent,
	NO_DATA_HINT,
	overspentText,
	type Slo,
	sliTone,
} from "../model/shared/slo-derive"
import { ChartCard } from "../../../kit/ChartCard"
import { StatRail, StatRailItem, StatRailLoading } from "../../../kit/StatRail"
import type { SloModel } from "./def"
import { SloMessage as Msg } from "./messages"

export type H = Html.H<Msg>

export type ChartContext = Readonly<{ theme: ThemeColors; timeZone: string; nowMs: number }>

/** A read's state as the page draws it: still loading, failed, or its value. */
export type Read<A> =
	| Readonly<{ _tag: "Loading" }>
	| Readonly<{ _tag: "Failed"; failure: LoadFailure }>
	| Readonly<{ _tag: "Loaded"; value: A }>

/** Everything the SLO's body draws from. */
export type SloView = Readonly<{
	model: SloModel
	slo: Slo
	status: Read<V2SloStatus>
	history: Read<V2SloHistory>
	destinations: ReadonlyArray<AlertDestinationRow> | null
	incidents: ReadonlyArray<AlertIncidentRow> | null
	isIncidentsDegraded: boolean
	isIncidentsUnavailable: boolean
	/** The charts can draw: the runtime loaded and the theme read. */
	charts: ChartContext | null
	isChartRuntimeFailed: boolean
	grants: ReadonlyArray<Policy.Permission>
	timeZone: string
}>

/** The budget tile: "No data" with no events, and no verdict on a handful of them. */
const budgetFigure = (
	slo: Slo,
	status: V2SloStatus,
): Readonly<{ value: string; tone: Tone; subline: string; eyebrowTooltip?: string }> => {
	if (hasNoData(status))
		return {
			value: "No data",
			tone: "neutral",
			subline: "No events to measure it against",
			eyebrowTooltip: NO_DATA_HINT,
		}
	const budget = status.budget_remaining
	const figure = { value: formatBudget(budget), tone: budgetToneOf(slo, status) }
	if (!isBudgetSpent(budget)) return { ...figure, subline: `Of the ${slo.window_days}-day budget` }
	// One failure in a handful of requests overspends any budget: the evaluator does not call it spent.
	if (!isSpent(slo, status)) return { ...figure, subline: "Too few events to judge" }
	return { ...figure, subline: budget < 0 ? `Spent: ${overspentText(budget)}` : "Fully spent" }
}

/** Current SLI against the target, the budget left and the events the window counted. */
export const Figures = (h: H, v: SloView) => {
	const { slo, status } = v
	switch (status._tag) {
		case "Failed":
			// The error card stands on its own: a panel's overflow would clip its icon and button.
			return ErrorState(h, {
				failure: status.failure,
				title: "Couldn't read the SLO's status",
				onRetry: Msg.ClickedRetryStatus(),
				className: "py-8",
			})
		case "Loading":
			return StatRailLoading(h, 3, 3)
		case "Loaded": {
			const value = status.value
			const bad = Num.ReducerMax.combine(0, Num.subtract(value.total_events, value.good_events))
			return StatRail(h, { columns: 3 }).children(
				StatRailItem(h, {
					eyebrow: "Current SLI",
					value: formatSli(value.sli),
					tone: sliTone(slo, value.sli),
					compact: true,
					subline: `Target ${formatTarget(slo)} over ${formatWindow(slo.window_days)}`,
				}),
				StatRailItem(h, { eyebrow: "Error budget left", compact: true, ...budgetFigure(slo, value) }),
				StatRailItem(h, {
					eyebrow: "Events counted",
					value: formatEvents(value.total_events),
					compact: true,
					subline:
						value.total_events === 0
							? "No entry-point spans in this window"
							: `${formatEvents(bad)} bad, ${formatEvents(value.good_events)} good`,
				}),
			)
		}
	}
}

type Row = Readonly<Record<string, string | number | boolean>>
type Points = V2SloHistory["points"]

const thresholdAxis = (value: number, color: string, label: string, fit: boolean): TimeseriesAxisSpec => ({
	thresholds: [{ value, color, label }],
	logScale: false,
	softMin: null,
	softMax: null,
	fitYAxisToData: fit,
})

const ChartSlot = (
	h: H,
	options: Readonly<{
		chartId: string
		chart: Chart.Model
		rows: ReadonlyArray<Row>
		axis: TimeseriesAxisSpec
		context: ChartContext
		onMessage: (message: Chart.Message) => Msg
	}>,
) =>
	h.div.class("h-56").children(
		AreaChart(h, {
			model: options.chart,
			onMessage: options.onMessage,
			chartId: options.chartId,
			data: options.rows,
			theme: options.context.theme,
			unit: "percent",
			timeZone: options.context.timeZone,
			nowMs: options.context.nowMs,
			className: chartFrameClass("fill"),
			showTooltip: true,
			legend: "hidden",
			mark: "line",
			axis: options.axis,
		}),
	)

/** The history's state as a panel body: a skeleton, the failure, nothing yet, or the chart. */
const HistoryBody = (
	h: H,
	v: SloView,
	failureTitle: string,
	draw: (points: Points, context: ChartContext) => ReturnType<typeof ChartSlot>,
) => {
	const { history } = v
	if (history._tag === "Failed")
		return ErrorState(h, {
			failure: history.failure,
			title: failureTitle,
			onRetry: Msg.ClickedRetryHistory(),
			className: "py-8",
		})
	const points = history._tag === "Loaded" ? history.value.points : null
	// One point per hour comes back either way; a window with no events has no SLI in any of them.
	if (points !== null && Arr.every(points, (point) => point.sli === null))
		return EmptyMessage(h, { className: "py-16 text-center" }).children("No events in this window")
	if (points === null || v.charts === null)
		return v.isChartRuntimeFailed
			? EmptyMessage(h, { className: "py-16 text-center" }).children(
					"The chart couldn't load. Reload the page to try again.",
				)
			: h.div.class("h-56").children(ChartSkeleton(h, "line"))
	return draw(points, v.charts)
}

/** Budget left over the window, hour by hour, against the 0% line it must stay above. */
export const BudgetPanel = (h: H, v: SloView) =>
	ChartCard(
		h,
		{
			title: "Error budget",
			legend: Typography(h, { size: "xs", tone: "muted" }).children(
				`Budget left over the trailing ${formatWindow(v.slo.window_days)}, hourly`,
			),
		},
		[
			PanelChartBody(h).children(
				HistoryBody(h, v, "Couldn't load the budget history", (points, ready) =>
					ChartSlot(h, {
						chartId: "slo-budget",
						chart: v.model.budgetChart,
						rows: Arr.map(points, (point) => ({
							bucket: point.at,
							"Budget left": point.budget_remaining,
						})),
						// Budget never passes 100% but can go negative: cap the top, leave the floor free.
						axis: {
							...thresholdAxis(
								0,
								resolveColor(ready.theme, "var(--severity-error)"),
								"0%",
								false,
							),
							max: 1,
							zeroLabel: "0%",
						},
						context: ready,
						onMessage: (message) => Msg.GotBudgetChartMessage({ message }),
					}),
				),
			),
		],
	).attr("aria-label", "Error budget")

/** The SLI of each hour against the target; hours without events leave a gap. */
export const SliPanel = (h: H, v: SloView) =>
	ChartCard(
		h,
		{
			title: "SLI",
			legend: Typography(h, { size: "xs", tone: "muted" }).children(
				`Hourly, target ${formatTarget(v.slo)}`,
			),
		},
		[
			PanelChartBody(h).children(
				HistoryBody(h, v, "Couldn't load the SLI history", (points, ready) =>
					ChartSlot(h, {
						chartId: "slo-sli",
						chart: v.model.sliChart,
						rows: Arr.flatMap(points, (point) =>
							point.sli === null ? [] : [{ bucket: point.at, SLI: point.sli }],
						),
						axis: thresholdAxis(
							Num.divideUnsafe(v.slo.target_percent, 100),
							resolveColor(ready.theme, "var(--severity-warn)"),
							`Target ${formatTarget(v.slo)}`,
							true,
						),
						context: ready,
						onMessage: (message) => Msg.GotSliChartMessage({ message }),
					}),
				),
			),
		],
	).attr("aria-label", "SLI")
