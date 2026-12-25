import type { Html } from "effect/ui/html"
import { errorRateClass } from "@maple/ui/lib/error-rate"
import { EMPTY_VALUE, formatErrorRate, formatLatency, formatNumber, formatRate } from "@maple/ui/lib/format"
import { latencyToneClass } from "@maple/ui/lib/latency-tone"
import { cn } from "@maple/ui/lib/utils"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Separator } from "@maple/views/kit/Display"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { Grid } from "@maple/views/kit/Grid"
import { Icon } from "@maple/views/kit/Icon"
import { IconButton } from "@maple/views/kit/IconButton"
import { ScrollArea } from "@maple/views/kit/ScrollArea"
import {
	DetailPanelHeader,
	EdgeRow,
	MetricTile,
	MetricValue,
	sampled,
} from "@maple/views/kit/service-map/PanelParts"
import { SidePanelFrame } from "@maple/views/kit/SidePanel"
import { HStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import {
	resolveDbNodeStyle,
	resolvePlanetScaleDbStyle,
} from "@maple/views/service-map/graph/service-map-db-style"
import type { PlanetScaleNodeMetrics } from "@maple/views/service-map/graph/service-map-utils"
import { DB_ICON } from "@maple/views/service-map/map/node-card"
import * as ServiceMap from "@maple/views/service-map/map/service-map"
import { Number as Num, Array as Arr, Option } from "effect"
import * as AsyncData from "@maple/views/data/async-data"
import type { TimeSearch } from "../../kit/time-controls"
import type { BranchStats, DbSummary } from "./data"
import type { DbChartsInputs } from "./DbCharts"
import { FailureAlert, HyperdriveSection, PlanetscaleSection, QueryActivity, TopQueries } from "./DbSections"
import type { ScopedRows } from "./derive"

// The database node's side panel (Effect UI), as `page/service-map/view-db-panel`.
// TODO(gcp): the Cloud SQL section that shows while a GCP connection collects metrics is not ported.

export type DatabasePanelInputs = Readonly<{
	nodeId: string
	dbSystem: string
	/** "" is the generic node (edges with no identified database). */
	dbNamespace: string
	planetscale: PlanetScaleNodeMetrics | undefined
	rows: ScopedRows
	durationSeconds: number
	serviceHref: (serviceName: string) => string
	window: TimeSearch
}>

/** What the panel reads besides its node: the map, the node's reads and the two plots. */
export type DatabasePanelState<M> = Readonly<{
	map: ServiceMap.Model
	dbSummary: AsyncData.AsyncData<DbSummary, LoadFailure>
	branchStats: AsyncData.AsyncData<BranchStats, LoadFailure>
	charts: DbChartsInputs<M>
	toMapMessage: (message: ServiceMap.Message) => M
}>

const hyperdriveOf = (map: ServiceMap.Model, nodeId: string) =>
	Option.getOrUndefined(
		Option.flatMapNullishOr(
			Arr.findFirst(map.source.rawNodes, (node) => node.id === nodeId),
			(node) => node.data.hyperdrive,
		),
	)

/** The node's numbers: the summary once it lands, the edges until then (quantiles have no fallback). */
const panelMetrics = (
	dbSummary: AsyncData.AsyncData<DbSummary, LoadFailure>,
	inputs: DatabasePanelInputs,
) => {
	const callers = Arr.filter(
		inputs.rows.dbEdges,
		(edge) => edge.dbSystem === inputs.dbSystem && edge.dbNamespace === inputs.dbNamespace,
	)
	const totalCalls = Arr.reduce(callers, 0, (sum, edge) => Num.sum(sum, edge.callCount))
	const totalErrors = Arr.reduce(callers, 0, (sum, edge) => Num.sum(sum, edge.errorCount))
	const errorRate = totalCalls > 0 ? Num.divideUnsafe(totalErrors, totalCalls) : 0
	const avgLatencyMs =
		totalCalls > 0
			? Num.divideUnsafe(
					Arr.reduce(callers, 0, (sum, edge) =>
						Num.sum(sum, Num.multiply(edge.avgDurationMs, edge.callCount)),
					),
					totalCalls,
				)
			: 0
	const estimatedCalls = Arr.reduce(callers, 0, (sum, edge) => Num.sum(sum, edge.estimatedCallCount))
	const response = Option.getOrNull(AsyncData.getData(dbSummary))
	const summary = response?.summary ?? null
	const queryCount = summary?.estimatedQueryCount ?? estimatedCalls
	return {
		callers,
		response,
		queryCount,
		callsPerSecond: Num.divideUnsafe(queryCount, Num.ReducerMax.combine(inputs.durationSeconds, 1)),
		errorRate: summary?.errorRate ?? errorRate,
		avgLatencyMs: summary?.avgDurationMs ?? avgLatencyMs,
		p50: summary?.p50DurationMs ?? null,
		p95: summary?.p95DurationMs ?? null,
		hasSampling: summary
			? summary.estimatedQueryCount > Num.increment(summary.queryCount)
			: Arr.some(callers, (caller) => caller.hasSampling),
	}
}

type PanelMetrics = ReturnType<typeof panelMetrics>

const metricsGrid = <M>(h: Html.H<M>, metrics: PanelMetrics) => {
	const { p50, p95 } = metrics
	return h.div
		.class("space-y-3")
		.children(
			Eyebrow(h, { as: "h4" }, ["Metrics"]),
			Grid(h, { cols: 2, gapX: "6", gapY: "4" }).children(
				MetricTile(
					h,
					"Queries",
					MetricValue(h, undefined, sampled(metrics.hasSampling, formatNumber(metrics.queryCount))),
				),
				MetricTile(
					h,
					"Throughput",
					MetricValue(
						h,
						undefined,
						sampled(metrics.hasSampling, formatRate(metrics.callsPerSecond)),
					),
					["calls/s"],
				),
				MetricTile(
					h,
					"Error rate",
					MetricValue(h, errorRateClass(metrics.errorRate), [formatErrorRate(metrics.errorRate)]),
				),
				MetricTile(
					h,
					"P50 latency",
					MetricValue(
						h,
						cn(p50 === null ? "text-muted-foreground" : latencyToneClass(p50, "p50")),
						[p50 === null ? EMPTY_VALUE : formatLatency(p50)],
					),
				),
				MetricTile(
					h,
					"P95 latency",
					MetricValue(
						h,
						cn(
							p95 === null
								? "text-muted-foreground"
								: p50 !== null && p95 > Num.multiply(p50, 3)
									? "text-severity-warn"
									: latencyToneClass(p95, "p95"),
						),
						[p95 === null ? EMPTY_VALUE : formatLatency(p95)],
					),
				),
				MetricTile(
					h,
					"Avg latency",
					MetricValue(h, cn(latencyToneClass(metrics.avgLatencyMs, "avg")), [
						formatLatency(metrics.avgLatencyMs),
					]),
				),
			),
		)
}

const header = <M>(h: Html.H<M>, inputs: DatabasePanelInputs, toMap: (message: ServiceMap.Message) => M) => {
	const style =
		inputs.planetscale === undefined
			? resolveDbNodeStyle(inputs.dbSystem, inputs.dbNamespace)
			: resolvePlanetScaleDbStyle(inputs.dbSystem, inputs.dbNamespace, inputs.planetscale.kind)
	return DetailPanelHeader(
		h,
		style.color,
		[
			Icon(h, DB_ICON[style.icon], {
				size: 14,
				className: "shrink-0",
				style: style.branded ? undefined : { color: style.color },
			}),
			Typography(h, { size: "sm", tone: "foreground", weight: "semibold", truncate: true }).children(
				style.title,
			),
			Eyebrow(h, { variant: "mono", className: "shrink-0" }, [style.badge]),
		],
		[
			IconButton(h, { size: "icon-xs", label: "Close" }, [Icon(h, "XmarkIcon")]).on(
				"click",
				toMap(ServiceMap.Message.ClickedCloseDetail()),
			),
		],
	)
}

/** The database's panel: header, metrics, the overlays, query activity, top shapes and callers. */
export const DatabasePanel = <M>(h: Html.H<M>, state: DatabasePanelState<M>, inputs: DatabasePanelInputs) => {
	const metrics = panelMetrics(state.dbSummary, inputs)
	const hyperdrive = hyperdriveOf(state.map, inputs.nodeId)
	const isWaiting = AsyncData.isLoading(state.dbSummary) || AsyncData.isRefreshing(state.dbSummary)
	return SidePanelFrame(h).children(
		header(h, inputs, state.toMapMessage),
		ScrollArea(h, { idPrefix: "service-map-db-scroll", className: "flex-1 min-h-0" }).children(
			h.div.class("p-4 space-y-5").children(
				metricsGrid(h, metrics),
				hyperdrive !== undefined && hyperdrive.length > 0
					? [HyperdriveSection(h, hyperdrive, inputs.window)]
					: [],
				inputs.planetscale === undefined
					? []
					: [PlanetscaleSection(h, state.branchStats, inputs.planetscale)],
				h.div.class("space-y-3").children(
					Separator(h, "horizontal", undefined),
					HStack(h, { gap: "2", justify: "between" }).children(
						Eyebrow(h, { as: "h4" }, ["Query activity"]),
						isWaiting && metrics.response !== null
							? [Typography(h, { size: "3xs", tone: "muted" }).children("Refreshing")]
							: [],
					),
					Option.toArray(FailureAlert(h, state.dbSummary)),
					// A failed read is not a window without spans.
					metrics.response === null && Option.isSome(AsyncData.getError(state.dbSummary))
						? []
						: QueryActivity(h, state.charts, metrics.response, isWaiting),
				),
				TopQueries(h, metrics.response),
				metrics.callers.length === 0
					? []
					: [
							h.div.class("space-y-3").children(
								Separator(h, "horizontal", undefined),
								Eyebrow(h, { as: "h4" }, ["Called by"]),
								h.div.class("space-y-1.5").children(
									Arr.map(metrics.callers, (caller) =>
										EdgeRow(h, {
											service: caller.sourceService,
											href: inputs.serviceHref(caller.sourceService),
											edge: caller,
											durationSeconds: inputs.durationSeconds,
											unit: "calls/s",
										}),
									),
								),
							),
						],
			),
		),
	)
}
