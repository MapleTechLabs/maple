// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * `/infra/vercel`: health first, then traffic against deploys, the projects, AI Gateway and real
 * users; the connect prompt while not connected.
 */
import { Component, Subscription, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import type { VercelIntegrationStatus } from "@maple/domain/http"
import { refreshingClass } from "@maple/ui/lib/refreshing"
import { cn } from "@maple/ui/lib/utils"
import { INFRA_CHART_TOKENS } from "@maple/views/charts/infra-metric-series"
import * as Chart from "@maple/views/kit/charts/Chart"
import { LinkedCursorMessage } from "@maple/views/kit/charts/LinkedCursor"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Grid } from "@maple/views/kit/Grid"
import { Duration, Schema, Stream } from "effect"
import { AsyncResult } from "effect/reactivity"
import { pollTicks } from "../../../../data/poll"
import type { TimeWindow } from "../../../../data/time-range"
import { DEFAULT_PRESET, seriesInput } from "../../../../page/infra-integrations/vercel/data"
import { pickTimeSearch } from "../../../../page/kit/view-tabs"
import { AppRoute, hrefOf } from "../../../../route"
import { InfraVercelSearch, VercelProjectScope } from "../../../../route/search"
import { appRequestsLayer, CloseRailSheet, Navigate, ShowToast } from "../../../app-requests"
import { reportRails } from "../../../chrome"
import { nativePageProps } from "../../../context"
import { DashboardPage, railSheetsOf } from "../../../kit/DashboardPage"
import { CONTEXT_RAIL, NO_RAILS } from "../../../outbox"
import { FLEET_BAND_BOXED, FleetBandLoading } from "../../../kit/InfraListParts"
import { rejectedRangeTitle, TimeSearchPatch } from "../../../kit/TimeRangePicker"
import { LoadChartRuntime, ReadThemeColors } from "../../../queries/chart-env"
import { type InfraWindow, ResolveInfraWindow } from "../../../queries/infra"
import { VercelStatus } from "../../../queries/integrations"
import {
	ListVercelProjects,
	ReadVercelAiGateway,
	ReadVercelDeployments,
	ReadVercelLatencySeries,
	ReadVercelRequestSeries,
	ReadVercelSpeedInsights,
	ReadVercelWebAnalytics,
	RefreshVercel,
	RefreshVercelStatus,
	RetryVercel,
	VercelSlot,
} from "../../../queries/vercel"
import {
	FrameControls,
	FrameFields,
	initFrame,
	pickedSearch,
	reloadSpin,
	resetSearch,
	windowArgs,
	windowOf,
} from "../../infra/kit/Frame"
import { failureOf, valueOf } from "../../infra/kit/results"
import { Band, Header, NoDataYet, NotConnected, Table, TracesOnlyNotice } from "./Body"
import { type Overview, overviewOf } from "./derive"
import { AiGatewayPanel, type Read, RealUsersPanel } from "./Panels"
import { ProjectTableLoading } from "./ProjectTable"
import { OverviewRail } from "./Rail"
import { OverviewStrips } from "./Strips"

/** Re-reads while no project has data, so the drains' first deliveries fill in without a reload. */
const EMPTY_REFRESH = Duration.seconds(15)
/** The strips' status classes name `--chart-2`. */
const THEME_TOKENS = [...INFRA_CHART_TOKENS, "--chart-2"]

export const VercelListProps = nativePageProps({ search: InfraVercelSearch })
export type VercelListProps = typeof VercelListProps.Type
type Search = VercelListProps["search"]

export const VercelListMessage = UiSchema.TaggedEnum({
	ChangedSearch: { value: Schema.String },
	ClickedClearSearch: {},
	/** A fleet band cell: its health filter on the projects table, or none to leave it. */
	ClickedScope: { scope: Schema.optional(VercelProjectScope) },
	ClickedClearFilters: {},
	ClickedReload: {},
	CompletedReloadSpin: { version: Schema.Number },
	ClickedResetTimeRange: {},
	PickedTimeRange: { patch: TimeSearchPatch },
	RejectedTimeRange: { maxRangeSeconds: Schema.Number },
	ClickedRetryStatus: {},
	ClickedRetry: { slot: VercelSlot },
	/** While the projects are empty: the drains' first deliveries fill in on their own. */
	TickedEmptyRefresh: {},
	GotChartMessage: { chartId: Schema.String, message: Chart.Message },
	GotLinkedCursor: { message: LinkedCursorMessage },
	ClosedRailSheet: {},
})
export type VercelListMessage = typeof VercelListMessage.Type
const Msg = VercelListMessage

export const CompleteVercelReloadSpin = reloadSpin("infra-vercel/CompleteReloadSpin", (version) =>
	Msg.CompletedReloadSpin({ version }),
)

type Queries = Readonly<{ status: AsyncResult.AsyncResult<VercelIntegrationStatus, unknown> }>

/** The connected status, or null while it loads, failed, or says not connected. */
const connectedOf = (queries: Queries): VercelIntegrationStatus | null => {
	const status = valueOf(queries.status)
	return status !== null && status.connected ? status : null
}

/** A read's args once the window is in and the status says connected (and, with `flag`, its drain is on). */
const gated = <A>(
	props: VercelListProps,
	queries: Queries & Readonly<{ window: AsyncResult.AsyncResult<InfraWindow, unknown> }>,
	isOn: (status: VercelIntegrationStatus) => boolean,
	more: (window: TimeWindow) => A,
) => {
	const status = connectedOf(queries)
	const window = valueOf(queries.window)
	return status === null || window === null || !isOn(status)
		? undefined
		: { orgId: props.context.orgId, ...more(window.window) }
}

const bounds = (w: TimeWindow) => ({ startTime: w.startTime, endTime: w.endTime })

const VercelListDef = Html.component({
	name: "VercelListPage",
	props: VercelListProps,
	model: Schema.Struct({ charts: Schema.Record(Schema.String, Chart.Model), ...FrameFields }),
	message: VercelListMessage,
	queries: {
		window: {
			query: ResolveInfraWindow,
			args: ({ props, model }) =>
				windowArgs(props.search, DEFAULT_PRESET, props.context.timeZone, model.refreshVersion),
		},
		status: { query: VercelStatus, args: ({ props }) => ({ orgId: props.context.orgId }) },
		chartRuntime: { query: LoadChartRuntime, args: () => ({}) },
		themeColors: { query: ReadThemeColors, args: () => ({ tokens: THEME_TOKENS }) },
		projects: {
			query: ListVercelProjects,
			args: ({ props, queries }) => gated(props, queries, () => true, bounds),
		},
		buckets: {
			query: ReadVercelRequestSeries,
			args: ({ props, queries }) => gated(props, queries, (s) => s.logsEnabled, seriesInput),
		},
		latency: {
			query: ReadVercelLatencySeries,
			args: ({ props, queries }) => gated(props, queries, (s) => s.tracesEnabled, seriesInput),
		},
		aiGateway: {
			query: ReadVercelAiGateway,
			args: ({ props, queries }) => gated(props, queries, (s) => s.aiGatewayEnabled, seriesInput),
		},
		deployments: {
			query: ReadVercelDeployments,
			args: ({ props, queries }) =>
				gated(
					props,
					queries,
					() => true,
					() => ({}),
				),
		},
		speedInsights: {
			query: ReadVercelSpeedInsights,
			args: ({ props, queries }) => gated(props, queries, (s) => s.speedInsightsEnabled, bounds),
		},
		webAnalytics: {
			query: ReadVercelWebAnalytics,
			args: ({ props, queries }) => gated(props, queries, (s) => s.webAnalyticsEnabled, bounds),
		},
	},
})

const navigate = (search: Search) =>
	Navigate.make({ url: hrefOf(AppRoute.InfraVercel({ search })), isReplace: false })

const readOf = <A>(result: AsyncResult.AsyncResult<A, LoadFailure>): Read<A> => ({
	value: valueOf(result),
	failure: failureOf(result),
})

export const VercelListPageNoDeps = VercelListDef.make({
	init: ($) => $.set({ charts: {}, ...initFrame() }),
	update: {
		ChangedSearch: ($, { value }) =>
			$.run(navigate({ ...$.props.search, q: value === "" ? undefined : value })),
		ClickedClearSearch: ($) => $.run(navigate({ ...$.props.search, q: undefined })),
		ClickedScope: ($, { scope }) => $.run(navigate({ ...$.props.search, scope })),
		ClickedClearFilters: ($) => $.run(navigate({ ...$.props.search, q: undefined, scope: undefined })),
		// The window re-reads up to now; a custom range cannot move, so its reads refetch too.
		ClickedReload: ($) => {
			const refreshVersion = $.model.refreshVersion + 1
			return $.evolve({ refreshVersion, isReloading: true })
				.run(RefreshVercel.make({}))
				.run(CompleteVercelReloadSpin.make({ version: refreshVersion }))
		},
		CompletedReloadSpin: ($, { version }) =>
			version === $.model.refreshVersion ? $.evolve({ isReloading: false }) : $.model,
		ClickedResetTimeRange: ($) => $.run(navigate(resetSearch($.props.search, DEFAULT_PRESET))),
		PickedTimeRange: ($, { patch }) => $.run(navigate(pickedSearch($.props.search, patch))),
		RejectedTimeRange: ($, { maxRangeSeconds }) =>
			$.run(
				ShowToast.make({
					type: "error",
					title: rejectedRangeTitle(maxRangeSeconds),
					description: "",
				}),
			),
		ClickedRetryStatus: ($) => $.run(RefreshVercelStatus.make({})),
		ClickedRetry: ($, { slot }) => $.run(RetryVercel.make({ slots: [slot] })),
		TickedEmptyRefresh: ($) => $.run(RetryVercel.make({ slots: ["projects", "buckets", "latency"] })),
		GotChartMessage: ($, { chartId, message }) =>
			$.evolve({
				charts: {
					...$.model.charts,
					[chartId]: Chart.update($.model.charts[chartId] ?? Chart.init(), message).model,
				},
			}),
		GotLinkedCursor: ($) => $.model,
		ClosedRailSheet: ($) => $.run(CloseRailSheet.make({})),
	},
	subscriptions: ($) => {
		const status = connectedOf($.queries)
		const projects = valueOf($.queries.projects)
		// With neither drain on, an empty page has nothing on the way worth polling for.
		const isEmpty =
			projects !== null &&
			projects.length === 0 &&
			status !== null &&
			(status.logsEnabled || status.tracesEnabled)
		return [
			// The rail is drawn once the team is connected.
			reportRails(status === null ? NO_RAILS : CONTEXT_RAIL),
			Subscription.make("vercel-empty-refresh", isEmpty, (empty) =>
				empty
					? pollTicks(EMPTY_REFRESH).pipe(Stream.map(() => Msg.TickedEmptyRefresh()))
					: Stream.empty,
			),
		]
	},
	view: (h, model) => {
		const props = h.props
		const queries = h.queries
		const timeZone = props.context.timeZone
		const window = windowOf(queries.window)
		const status = valueOf(queries.status)
		const statusFailure = failureOf(queries.status)
		const connected = status !== null && status.connected ? status : null
		const clock = { nowMs: window?.nowMs ?? 0, timeZone }
		const o: Overview | null =
			connected === null
				? null
				: overviewOf({
						status: connected,
						window: window?.window ?? null,
						nowMs: clock.nowMs,
						projects: valueOf(queries.projects),
						buckets: valueOf(queries.buckets),
						latency: valueOf(queries.latency),
						deployments: valueOf(queries.deployments),
					})
		const theme = AsyncResult.isSuccess(queries.chartRuntime) ? valueOf(queries.themeColors) : null
		const hero = Header(h, status)
		const main = (overview: Overview) => {
			const projectsFailure = failureOf(queries.projects)
			const waiting = queries.projects.waiting && valueOf(queries.projects) !== null
			const content = () => {
				if (projectsFailure !== null)
					return [
						ErrorState(h, {
							failure: projectsFailure,
							title: "Couldn't load Vercel projects",
							onRetry: Msg.ClickedRetry({ slot: "projects" }),
						}),
					]
				const rows = overview.rows
				if (rows === null) return [FleetBandLoading(h, 4, FLEET_BAND_BOXED), ProjectTableLoading(h)]
				if (rows.length === 0) return [NoDataYet(h, overview.status)]
				return [
					Band(h, overview, rows, props.search.scope, (scope) => Msg.ClickedScope({ scope })),
					overview.status.logsEnabled ? null : TracesOnlyNotice(h),
					...OverviewStrips(h, {
						overview,
						buckets: {
							isLoaded: valueOf(queries.buckets) !== null,
							failure: failureOf(queries.buckets),
						},
						latencyFailure: failureOf(queries.latency),
						theme,
						timeZone,
						charts: model.charts,
						onChart: (chartId, message) => Msg.GotChartMessage({ chartId, message }),
						onLinkedCursor: (message) => Msg.GotLinkedCursor({ message }),
						onRetryBuckets: Msg.ClickedRetry({ slot: "buckets" }),
						onRetryLatency: Msg.ClickedRetry({ slot: "latency" }),
					}),
					Table(h, overview, rows, {
						search: props.search,
						status: overview.status,
						time: pickTimeSearch(props.search),
						clock,
						onSearch: (value) => Msg.ChangedSearch({ value }),
						onClearSearch: Msg.ClickedClearSearch(),
						onClearFilters: Msg.ClickedClearFilters(),
					}),
					Grid(h, { cols: 1, lg: 2, gap: "6" }).children(
						AiGatewayPanel(h, {
							isEnabled: overview.status.aiGatewayEnabled,
							read: readOf(queries.aiGateway),
							onRetry: Msg.ClickedRetry({ slot: "aiGateway" }),
						}),
						RealUsersPanel(h, {
							webAnalytics: {
								isEnabled: overview.status.webAnalyticsEnabled,
								read: readOf(queries.webAnalytics),
								onRetry: Msg.ClickedRetry({ slot: "webAnalytics" }),
							},
							speedInsights: {
								isEnabled: overview.status.speedInsightsEnabled,
								read: readOf(queries.speedInsights),
								onRetry: Msg.ClickedRetry({ slot: "speedInsights" }),
							},
						}),
					),
				]
			}
			return h.div
				.attrs({
					class: cn("space-y-6", refreshingClass(waiting)),
					"aria-busy": waiting ? "true" : undefined,
				})
				.children(...content())
		}
		const body =
			statusFailure !== null
				? ErrorState(h, {
						failure: statusFailure,
						title: "Couldn't load the Vercel connection",
						onRetry: Msg.ClickedRetryStatus(),
					})
				: status === null
					? FleetBandLoading(h, 4, FLEET_BAND_BOXED)
					: o === null
						? NotConnected(h)
						: main(o)
		return h.div.class("contents").children(
			DashboardPage(
				h,
				{
					gap: "lg",
					titleContent: hero.title,
					actions: FrameControls(h, {
						id: "vercel-time-range",
						search: props.search,
						defaultPreset: DEFAULT_PRESET,
						window,
						isReloading: model.isReloading,
						isFailed: false,
						onReset: Msg.ClickedResetTimeRange(),
						onReload: Msg.ClickedReload(),
						onPick: (patch) => Msg.PickedTimeRange({ patch }),
						onReject: (maxRangeSeconds) => Msg.RejectedTimeRange({ maxRangeSeconds }),
					}),
					rightPanel:
						o === null ? undefined : OverviewRail(h, o, valueOf(queries.deployments), clock),
					rails: railSheetsOf(props, Msg.ClosedRailSheet()),
				},
				[body],
			),
		)
	},
})

export const VercelListPage = VercelListPageNoDeps.pipe(
	Component.provide([
		ResolveInfraWindow.layer,
		VercelStatus.layer,
		LoadChartRuntime.layer,
		ReadThemeColors.layer,
		ListVercelProjects.layer,
		ReadVercelRequestSeries.layer,
		ReadVercelLatencySeries.layer,
		ReadVercelAiGateway.layer,
		ReadVercelDeployments.layer,
		ReadVercelSpeedInsights.layer,
		ReadVercelWebAnalytics.layer,
		RefreshVercel.layer,
		RefreshVercelStatus.layer,
		RetryVercel.layer,
		...appRequestsLayer,
	]),
)
