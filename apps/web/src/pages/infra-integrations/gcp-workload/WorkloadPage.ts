// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** `/infra/gcp/$service/$name`: one workload, or a Cloud SQL instance; each is its own instance. */
import * as Num from "effect/Number"
import { Component } from "effect/ui"
import type { LoadFailure } from "@maple/views/data/load-failure"
import * as Chart from "@maple/views/kit/charts/Chart"
import { LinkedCursorMessage } from "@maple/views/kit/charts/LinkedCursor"
import { AsyncResult } from "effect/reactivity"
import { gcpConsoleLinks } from "../model/gcp/inventory"
import { gcpWorkloadLocation, gcpWorkloadName, gcpWorkloadProject } from "../model/gcp/tabs"
import { AppRoute, hrefOf } from "../../../route"
import { zoomSearchPatch } from "../../../kit/chart-zoom"
import { platformSource } from "../../../root/shell/source-link"
import { appRequestsLayer, Navigate, ShowToast } from "../../../app-requests"
import { reportBreadcrumbs, reportSource } from "../../../chrome"
import { DashboardPage } from "../../../kit/DashboardPage"
import { rejectedRangeTitle } from "../../../kit/TimeRangePicker"
import { LoadChartRuntime, ReadThemeColors } from "../../../queries/chart-env"
import { ReadGcpFleet, ReadGcpResources, RefreshGcpInfra } from "../../../queries/gcp-infra"
import {
	ReadGcpOverview,
	ReadGcpStatementSpans,
	ReadGcpTimeseries,
	ReadGcpTopQueries,
	ReadGcpTraceSide,
	RetryGcpStatementSpans,
} from "../../../queries/gcp-workload"
import { ResolveInfraWindow } from "../../../queries/infra"
import { FrameControls, initFrame, pickedSearch, resetSearch, windowOf } from "../../infra/kit/Frame"
import { failureOf, valueOf } from "../../infra/kit/results"
import {
	CompleteWorkloadReloadSpin,
	DEFAULT_PRESET,
	serviceOf,
	WorkloadDef,
	WorkloadMessage as Msg,
	type WorkloadProps,
	type WorkloadSearch,
} from "./def"
import { keysOf, pageOf, peekOf, statementsOf } from "./derive"
import { QueryPeekSheet } from "./QueryPeekSheet"
import { WorkloadRail } from "./Rail"
import { LoadingGrid } from "./view"
import { Header } from "./view"
import { isMetricsFailed, NodesSection, type Read, WorkloadBody } from "./WorkloadBody"
import { Option } from "effect"

const INIT_CHART = Chart.init()

const readOf = <A>(result: AsyncResult.AsyncResult<A, LoadFailure>): Read<A> => ({
	value: valueOf(result),
	isWaiting: AsyncResult.isSuccess(result) && result.waiting,
	failure: failureOf(result),
})

const navigate = (props: WorkloadProps, search: WorkloadSearch, isReplace = false) =>
	Navigate.make({
		url: hrefOf(AppRoute.InfraGcpResource({ service: props.service, name: props.name, search })),
		isReplace,
	})

/** Infrastructure, the Google Cloud view the workload is listed on, then the workload. */
export const breadcrumbsOf = (props: WorkloadProps) => {
	const service = serviceOf(props.service) ?? "cloudRun"
	return [
		{ label: "Infrastructure", href: "/infra" },
		{ label: "Google Cloud", href: `/infra/gcp?tab=${service}` },
		{ label: gcpWorkloadName(service, keysOf(service, props.name, props.search)) },
	]
}

export const WorkloadPageNoDeps = WorkloadDef.make({
	init: ($) => {
		const next = $.set({ charts: {}, showAllQueries: false, ...initFrame() })
		// A mistyped service has no page: the list falls back to its first view.
		return serviceOf($.props.service) === undefined
			? next.run(Navigate.make({ url: hrefOf(AppRoute.InfraGcp({ search: {} })), isReplace: true }))
			: next
	},
	update: {
		GotChartMessage: ($, { chartId, message }) =>
			$.evolve({
				charts: {
					...$.model.charts,
					[chartId]: Chart.update($.model.charts[chartId] ?? INIT_CHART, message),
				},
			}),
		GotLinkedCursor: ($, { message }) =>
			LinkedCursorMessage.match(message, {
				CompletedMountLinkedCursor: () => $.model,
				SelectedChartRange: (range) =>
					$.run(navigate($.props, { ...$.props.search, ...zoomSearchPatch(range) })),
			}),
		ClickedRetryTimeseries: ($) => $.run(RefreshGcpInfra.make({})),
		ClickedShowAllQueries: ($) => $.evolve({ showAllQueries: !$.model.showAllQueries }),
		ClickedStatement: ($, { queryHash }) =>
			$.run(navigate($.props, { ...$.props.search, peek: queryHash })),
		ClosedQueryPeek: ($) => $.run(navigate($.props, { ...$.props.search, peek: undefined }, true)),
		ClickedRetryStatementSpans: ($) => $.run(RetryGcpStatementSpans.make({})),
		ClickedReload: ($) => {
			const refreshVersion = Num.increment($.model.refreshVersion)
			return $.evolve({ refreshVersion, isReloading: true })
				.run(RefreshGcpInfra.make({}))
				.run(CompleteWorkloadReloadSpin.make({ version: refreshVersion }))
		},
		CompletedReloadSpin: ($, { version }) =>
			version === $.model.refreshVersion ? $.evolve({ isReloading: false }) : $.model,
		ClickedResetTimeRange: ($) => $.run(navigate($.props, resetSearch($.props.search, DEFAULT_PRESET))),
		PickedTimeRange: ($, { patch }) => $.run(navigate($.props, pickedSearch($.props.search, patch))),
		RejectedTimeRange: ($, { maxRangeSeconds }) =>
			$.run(
				ShowToast.make({
					type: "error",
					title: rejectedRangeTitle(maxRangeSeconds),
					description: "",
				}),
			),
	},
	subscriptions: ($) => [reportBreadcrumbs(breadcrumbsOf($.props)), reportSource(platformSource("gcp"))],
	view: (h, model) => {
		const props = h.props
		const queries = h.queries
		const service = serviceOf(props.service) ?? "cloudRun"
		const keys = keysOf(service, props.name, props.search)
		const resolved = windowOf(queries.window)
		const window = resolved?.window ?? null
		const timeseries = readOf(queries.timeseries)
		const points = timeseries.value ?? []
		const traceSide = readOf(queries.traceSide)
		const statements = statementsOf(valueOf(queries.topQueries), points)
		const data = pageOf({
			service,
			name: props.name,
			keys,
			window,
			points,
			resources: valueOf(queries.resource),
			overview: valueOf(queries.overview),
			sqlInventory: valueOf(queries.sqlInventory),
			fleet: valueOf(queries.fleet),
			traceSide: traceSide.value,
			statements,
		})
		const timeSearch = {
			startTime: props.search.startTime,
			endTime: props.search.endTime,
			timePreset: props.search.timePreset,
		}
		const timeZone = props.context.timeZone
		const theme = AsyncResult.isSuccess(queries.chartRuntime) ? valueOf(queries.themeColors) : null
		const databases = data.traceSide?.databases ?? []
		const instanceName = gcpWorkloadName(service, keys)
		const hero = Header(h, service, data)
		const ctx =
			theme === null
				? null
				: {
						theme,
						timeZone,
						charts: model.charts,
						onChart: (chartId: string, message: Chart.Message) =>
							Msg.GotChartMessage({ chartId, message }),
						onLinkedCursor: (message: Parameters<typeof Msg.GotLinkedCursor>[0]["message"]) =>
							Msg.GotLinkedCursor({ message }),
					}
		return h.div.class("contents").children(
			data.sql === undefined
				? null
				: QueryPeekSheet(h, {
						peek: peekOf(statements, traceSide.value, props.search.peek),
						where: databases.length === 1 ? `${instanceName} / ${databases[0]}` : instanceName,
						spans: readOf(queries.statementSpans),
						traceSide,
						timeSearch,
						timeZone,
						nowMs: resolved?.nowMs ?? 0,
					}),
			DashboardPage(
				h,
				{
					gap: "md",
					titleContent: hero.title,
					actions: FrameControls(h, {
						id: "gcp-workload-time-range",
						search: props.search,
						defaultPreset: DEFAULT_PRESET,
						window: resolved,
						isReloading: model.isReloading,
						isFailed: isMetricsFailed(timeseries, data),
						onReset: Msg.ClickedResetTimeRange(),
						onReload: Msg.ClickedReload(),
						onPick: (patch) => Msg.PickedTimeRange({ patch }),
						onReject: (maxRangeSeconds) => Msg.RejectedTimeRange({ maxRangeSeconds }),
					}),
					rightPanel: WorkloadRail(h, {
						service,
						project: gcpWorkloadProject(service, keys) || undefined,
						location: gcpWorkloadLocation(service, keys) || undefined,
						resource: data.resource,
						facts: data.facts,
						health: data.sql?.health ?? [],
						traced:
							data.telemetry.traced && data.overviewLoaded
								? { name: data.telemetry.serviceName, service: data.tracedService }
								: undefined,
						logs: { service: data.telemetry.logsService, attrs: data.telemetry.logAttrs },
						serviceMap: Option.getOrUndefined(
							Option.map(Option.fromUndefinedOr(data.sql), (sql) => ({
								focusService: sql.focusService,
							})),
						),
						consoleLinks: gcpConsoleLinks(service, keys),
						timeSearch,
					}),
				},
				ctx === null
					? [hero.body, LoadingGrid(h, service)]
					: [
							hero.body,
							WorkloadBody(
								h,
								{
									service,
									window,
									data,
									timeseries,
									topQueries: readOf(queries.topQueries),
									showAllQueries: model.showAllQueries,
									peekHash: props.search.peek,
									timeSearch,
									ctx,
								},
								Msg.ClickedRetryTimeseries(),
							),
							NodesSection(h, service, window, data, readOf(queries.nodes), timeSearch, ctx),
						],
			),
		)
	},
})

export const WorkloadPage = WorkloadPageNoDeps.pipe(
	Component.provide([
		ResolveInfraWindow.layer,
		ReadGcpTimeseries.layer,
		ReadGcpResources.layer,
		ReadGcpOverview.layer,
		ReadGcpFleet.layer,
		ReadGcpTopQueries.layer,
		ReadGcpTraceSide.layer,
		ReadGcpStatementSpans.layer,
		LoadChartRuntime.layer,
		ReadThemeColors.layer,
		RefreshGcpInfra.layer,
		RetryGcpStatementSpans.layer,
		...appRequestsLayer,
	]),
)
