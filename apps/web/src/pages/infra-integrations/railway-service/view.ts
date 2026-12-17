// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Railway service page's body (Effect UI), as `railway/service/view`: stats, then the charts. */
import type { Html } from "effect/ui/html"
import { formatBytes, formatPercent } from "@maple/ui/lib/format"
import type * as Chart from "@maple/views/charts/chart"
import type { LinkedCursorMessage } from "@maple/views/kit/charts/LinkedCursor"
import type { ThemeColors } from "@maple/views/charts/theme-colors"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Number as Num, Array as Arr } from "effect"
import { AsyncResult } from "effect/reactivity"
import type { TracedService } from "../model/kit/traced"
import { shareOfLimit } from "../model/railway/format"
import type { RailwayServiceRow, RailwayServiceTimeseriesRow } from "../model/railway/model"
import { formatCores } from "../../infra/kit/format"
import type { TimeSearch } from "../../../kit/time-controls"
import { pickTimeSearch } from "../../../kit/view-tabs"
import { AppRoute, hrefOf } from "../../../route"
import { HeroChip } from "../../../kit/InfraDetailParts"
import { type MetricChart, MetricChartCards, MetricChartsLoading } from "../../../kit/MetricChartCards"
import { StatRail, StatRailItem } from "../../../kit/StatRail"
import { valueOf } from "../../infra/kit/results"

const LINKED_CHART_ID = "railway-service"

/** Ids are the keys of the chart models. */
export const CHARTS: ReadonlyArray<MetricChart<RailwayServiceTimeseriesRow>> = [
	{
		id: "CPU",
		unit: "cores",
		series: [
			["Average", (row) => row.cpuAvg],
			["Peak", (row) => row.cpuMax],
		],
	},
	{
		id: "Memory",
		unit: "bytes",
		series: [
			["Average", (row) => row.memoryAvg],
			["Peak", (row) => row.memoryMax],
		],
	},
	{
		id: "Network (as reported by Railway)",
		unit: "bytes",
		series: [
			["Received", (row) => row.networkRx],
			["Sent", (row) => row.networkTx],
		],
	},
	{
		id: "Disk",
		unit: "bytes",
		series: [
			["Volume", (row) => row.diskVolume],
			["Ephemeral", (row) => row.diskEphemeral],
		],
	},
]

export const Stats = <M>(h: Html.H<M>, service: RailwayServiceRow) => {
	const cpuShare = shareOfLimit(service.cpuAvg, service.cpuLimit)
	const memoryShare = shareOfLimit(service.memoryAvg, service.memoryLimit)
	return StatRail(h, {}).children(
		StatRailItem(h, {
			compact: true,
			eyebrow: "Avg CPU",
			value: `${formatCores(service.cpuAvg)} vCPU`,
			subline:
				cpuShare === null
					? undefined
					: `${formatPercent(Num.divideUnsafe(cpuShare, 100))} of ${formatCores(service.cpuLimit)} vCPU`,
		}),
		StatRailItem(h, {
			compact: true,
			eyebrow: "Avg memory",
			value: formatBytes(service.memoryAvg),
			subline:
				memoryShare === null
					? undefined
					: `${formatPercent(Num.divideUnsafe(memoryShare, 100))} of ${formatBytes(service.memoryLimit)}`,
		}),
		StatRailItem(h, { compact: true, eyebrow: "Peak memory", value: formatBytes(service.memoryMax) }),
		StatRailItem(h, { compact: true, eyebrow: "Replicas", value: String(service.replicas) }),
	)
}

export type ChartsInputs<M> = Readonly<{
	series: AsyncResult.AsyncResult<ReadonlyArray<RailwayServiceTimeseriesRow>, LoadFailure>
	/** Null until the chart library loaded and the theme's colours are read. */
	theme: ThemeColors | null
	charts: Readonly<Record<string, Chart.Model>>
	initChart: Chart.Model
	timeZone: string
	onChart: (chartId: string, message: Chart.Message) => M
	onLinkedCursor: (message: LinkedCursorMessage) => M
	onRetry: M
}>

export const Charts = <M>(h: Html.H<M>, inputs: ChartsInputs<M>) => {
	const theme = inputs.theme
	const grid = (buckets: ReadonlyArray<RailwayServiceTimeseriesRow>, isWaiting: boolean) =>
		theme === null
			? MetricChartsLoading(h, CHARTS.length)
			: MetricChartCards(h, {
					idPrefix: "railway",
					linkedChartId: LINKED_CHART_ID,
					charts: CHARTS,
					buckets,
					models: inputs.charts,
					initChart: inputs.initChart,
					onChart: inputs.onChart,
					onLinkedCursor: inputs.onLinkedCursor,
					theme,
					timeZone: inputs.timeZone,
					isWaiting,
				})
	const failed = (failure: LoadFailure) =>
		ErrorState(h, { failure, title: "Couldn't load service metrics", onRetry: inputs.onRetry })
	// A failed refetch keeps the last buckets on screen, unless there were none.
	const stale = valueOf(inputs.series)
	return AsyncResult.matchWithError(inputs.series, {
		onInitial: () => MetricChartsLoading(h, CHARTS.length),
		onError: (failure) => (stale === null || stale.length === 0 ? failed(failure) : grid(stale, false)),
		onDefect: (defect) => failed(toLoadFailure(defect)),
		onSuccess: ({ value, waiting }) => grid(value, waiting),
	})
}

/** The traced service named like this one, linked; nothing until the window's services load. */
export const TracedChip = <M>(
	h: Html.H<M>,
	traced: ReadonlyArray<TracedService> | null,
	service: RailwayServiceRow,
	search: TimeSearch,
) => {
	if (traced === null) return null
	return Arr.some(traced, (row) => row.serviceName === service.serviceName)
		? h.a
				.attr(
					"href",
					hrefOf(
						AppRoute.Service({
							serviceName: service.serviceName,
							search: pickTimeSearch(search),
						}),
					),
				)
				.children(HeroChip(h, ["traced as ", service.serviceName]))
		: HeroChip(h, "no traces matched")
}
