// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * `/infra/vercel/$projectId`: one tab at a time (`tab`), each reading only what it shows, beside the
 * rail every tab shares. Another project is another instance.
 */
import { Component, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import type { VercelIntegrationStatus, VercelProjectStatus } from "@maple/domain/http"
import { formatCost } from "@maple/agent-sessions"
import * as BarChart from "@maple/views/charts/bar-chart"
import { INFRA_CHART_TOKENS } from "@maple/views/charts/infra-metric-series"
import * as Chart from "@maple/views/kit/charts/Chart"
import { LinkedCursorMessage } from "@maple/views/kit/charts/LinkedCursor"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Array as Arr, Option, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { DEFAULT_PRESET, linkTime } from "../../../../page/infra-integrations/vercel/data"
import {
	type VercelProjectRow,
	vercelProjectRow,
} from "../../../../page/infra-integrations/vercel/list-model"
import { pickTimeSearch, type TimeSearch } from "../../../../page/kit/view-tabs"
import { AppRoute, hrefOf } from "../../../../route"
import { InfraVercelProjectSearch, VercelBreakdownBy, type VercelProjectTab } from "../../../../route/search"
import { appRequestsLayer, CloseRailSheet, Navigate, ShowToast } from "../../../app-requests"
import { reportBreadcrumbs, reportRails } from "../../../chrome"
import { nativePageProps } from "../../../context"
import { DashboardPage, railSheetsOf } from "../../../kit/DashboardPage"
import { CONTEXT_RAIL } from "../../../outbox"
import { rejectedRangeTitle, TimeSearchPatch } from "../../../kit/TimeRangePicker"
import { LoadChartRuntime, ReadThemeColors } from "../../../queries/chart-env"
import { type InfraWindow, ResolveInfraWindow } from "../../../queries/infra"
import { VercelStatus } from "../../../queries/integrations"
import {
	ListVercelProjects,
	ReadVercelAiGateway,
	ReadVercelBreakdown,
	ReadVercelDependencies,
	ReadVercelDeployments,
	ReadVercelFunctionSeries,
	ReadVercelFunctions,
	ReadVercelLatencySeries,
	ReadVercelProjectDetail,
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
import { valueOf } from "../../infra/kit/results"
import { Header, TabStrip } from "./Header"
import { ProjectRail } from "./Rail"
import { type Reads, readsOf, tabOf } from "./reads"
import { TabBody, type TabMessages } from "./TabBody"

/** The strips name the status-class, severity and marker colours too. */
const THEME_TOKENS = [
	...INFRA_CHART_TOKENS,
	"--chart-2",
	"--severity-warn",
	"--severity-error",
	"--muted-foreground",
	...BarChart.BAR_CHART_TOKENS,
]

export const VercelProjectProps = nativePageProps({
	projectId: Schema.String,
	search: InfraVercelProjectSearch,
})
export type VercelProjectProps = typeof VercelProjectProps.Type
type Search = VercelProjectProps["search"]

const Status = Schema.NullOr(Schema.Literals(["4xx", "5xx"]))

export const VercelProjectMessage = UiSchema.TaggedEnum({
	ClickedRetry: { slots: Schema.Array(VercelSlot) },
	ClickedRetryStatus: {},
	ClickedBreakdownBy: { by: VercelBreakdownBy },
	ClickedBreakdownStatus: { status: Status },
	/** A breakdown row: narrows the traffic tab to its value, or back when it is already picked. */
	ClickedBreakdownRow: { value: Schema.NullOr(Schema.String) },
	/** A route's row: narrows the charts to it, or back to every route when it is already picked. */
	ClickedFunctionRoute: { route: Schema.NullOr(Schema.String) },
	/** A dependency's row: narrows the charts to invocations that called it, or back. */
	ClickedDependencyHost: { host: Schema.NullOr(Schema.String) },
	ClickedVitalsRow: { by: Schema.Literals(["route", "device"]), value: Schema.NullOr(Schema.String) },
	ClickedVisitsRow: {
		by: Schema.Literals(["page", "referrer", "country"]),
		value: Schema.NullOr(Schema.String),
	},
	ClickedReload: {},
	CompletedReloadSpin: { version: Schema.Number },
	ClickedResetTimeRange: {},
	PickedTimeRange: { patch: TimeSearchPatch },
	RejectedTimeRange: { maxRangeSeconds: Schema.Number },
	GotChartMessage: { chartId: Schema.String, message: Chart.Message },
	GotLinkedCursor: { message: LinkedCursorMessage },
	ClosedRailSheet: {},
})
export type VercelProjectMessage = typeof VercelProjectMessage.Type
const Msg = VercelProjectMessage

export const CompleteVercelProjectReloadSpin = reloadSpin(
	"infra-vercel-project/CompleteReloadSpin",
	(version) => Msg.CompletedReloadSpin({ version }),
)

type Queries = Readonly<{
	window: AsyncResult.AsyncResult<InfraWindow, unknown>
	status: AsyncResult.AsyncResult<VercelIntegrationStatus, unknown>
}>

/** The reads' args once the window is in; each is `undefined` while its tab or drain is off. */
const readsFor = (props: VercelProjectProps, queries: Queries): Reads | null => {
	const window = valueOf(queries.window)
	return window === null
		? null
		: readsOf({
				orgId: props.context.orgId,
				projectId: props.projectId,
				search: props.search,
				window: window.window,
				status: valueOf(queries.status),
			})
}

const VercelProjectDef = Html.component({
	name: "VercelProjectPage",
	props: VercelProjectProps,
	model: Schema.Struct({ charts: Schema.Record(Schema.String, Chart.Model), ...FrameFields }),
	message: VercelProjectMessage,
	queries: {
		window: {
			query: ResolveInfraWindow,
			args: ({ props, model }) =>
				windowArgs(props.search, DEFAULT_PRESET, props.context.timeZone, model.refreshVersion),
		},
		status: { query: VercelStatus, args: ({ props }) => ({ orgId: props.context.orgId }) },
		chartRuntime: { query: LoadChartRuntime, args: () => ({}) },
		themeColors: { query: ReadThemeColors, args: () => ({ tokens: THEME_TOKENS }) },
		// The builds are the project's newest, whatever the window: read at once.
		deployments: {
			query: ReadVercelDeployments,
			args: ({ props }) => ({ orgId: props.context.orgId, projectId: props.projectId }),
		},
		projects: {
			query: ListVercelProjects,
			args: ({ props, queries }) => readsFor(props, queries)?.projects,
		},
		buckets: {
			query: ReadVercelRequestSeries,
			args: ({ props, queries }) => readsFor(props, queries)?.buckets,
		},
		latency: {
			query: ReadVercelLatencySeries,
			args: ({ props, queries }) => readsFor(props, queries)?.latency,
		},
		breakdown: {
			query: ReadVercelBreakdown,
			args: ({ props, queries }) => readsFor(props, queries)?.breakdown,
		},
		detail: {
			query: ReadVercelProjectDetail,
			args: ({ props, queries }) => readsFor(props, queries)?.detail,
		},
		aiGateway: {
			query: ReadVercelAiGateway,
			args: ({ props, queries }) => readsFor(props, queries)?.aiGateway,
		},
		functions: {
			query: ReadVercelFunctions,
			args: ({ props, queries }) => readsFor(props, queries)?.functions,
		},
		functionSeries: {
			query: ReadVercelFunctionSeries,
			args: ({ props, queries }) => readsFor(props, queries)?.functionSeries,
		},
		dependencies: {
			query: ReadVercelDependencies,
			args: ({ props, queries }) => readsFor(props, queries)?.dependencies,
		},
		speedInsights: {
			query: ReadVercelSpeedInsights,
			args: ({ props, queries }) => readsFor(props, queries)?.speedInsights,
		},
		webAnalytics: {
			query: ReadVercelWebAnalytics,
			args: ({ props, queries }) => readsFor(props, queries)?.webAnalytics,
		},
	},
})

const navigate = (props: VercelProjectProps, search: Search) =>
	Navigate.make({
		url: hrefOf(AppRoute.InfraVercelProject({ projectId: props.projectId, search })),
		isReplace: false,
	})

/** A row click narrows to its value, or back when it is the picked one (or `null`). */
const toggled = <A>(value: A | null, current: A | undefined): A | undefined =>
	value === null || value === current ? undefined : value

type Facts = Readonly<{
	project: VercelProjectStatus | null
	row: VercelProjectRow | null
	title: string
	serviceName: string | null
}>

/** The inventory's view of the project, its row, its title and the service its spans are named after. */
export const factsOf = (
	projectId: string,
	status: Readonly<{ projects: ReadonlyArray<VercelProjectStatus> }> | null,
	projects: Parameters<typeof vercelProjectRow>[2] | null,
): Facts => {
	const project = Option.getOrNull(Arr.findFirst(status?.projects ?? [], (p) => p.id === projectId))
	// A failed status read still shows the row, under its id.
	const row = projects === null ? null : vercelProjectRow(projectId, status?.projects ?? [], projects)
	const serviceName =
		Option.getOrNull(
			Option.map(
				Arr.findFirst(projects ?? [], (r) => r.projectId === projectId),
				(r) => r.serviceName,
			),
		) || null
	return { project, row, title: project?.name ?? row?.name ?? projectId, serviceName }
}

/** Infrastructure, Vercel, then this project. */
export const breadcrumbsOf = (title: string) => [
	{ label: "Infrastructure", href: "/infra" },
	{ label: "Vercel", href: "/infra/vercel" },
	{ label: title },
]

const MESSAGES: TabMessages<VercelProjectMessage> = {
	onChart: (chartId, message) => Msg.GotChartMessage({ chartId, message }),
	onLinkedCursor: (message) => Msg.GotLinkedCursor({ message }),
	onRetryRequests: Msg.ClickedRetry({ slots: ["projects", "buckets", "latency"] }),
	onRetryDetail: Msg.ClickedRetry({ slots: ["detail"] }),
	onRetryBreakdown: Msg.ClickedRetry({ slots: ["breakdown"] }),
	onRetryDeployments: Msg.ClickedRetry({ slots: ["deployments"] }),
	onRetryAiGateway: Msg.ClickedRetry({ slots: ["aiGateway"] }),
	onRetryFunctions: Msg.ClickedRetry({ slots: ["functions"] }),
	onRetryFunctionSeries: Msg.ClickedRetry({ slots: ["functionSeries"] }),
	onRetryDependencies: Msg.ClickedRetry({ slots: ["dependencies"] }),
	onRetrySpeedInsights: Msg.ClickedRetry({ slots: ["speedInsights"] }),
	onRetryWebAnalytics: Msg.ClickedRetry({ slots: ["webAnalytics"] }),
	onBreakdownBy: (by) => Msg.ClickedBreakdownBy({ by }),
	onBreakdownStatus: (status) => Msg.ClickedBreakdownStatus({ status }),
	onBreakdownRow: (value) => Msg.ClickedBreakdownRow({ value }),
	onFunctionRoute: (route) => Msg.ClickedFunctionRoute({ route }),
	onDependencyHost: (host) => Msg.ClickedDependencyHost({ host }),
	onVitalsRow: (by, value) => Msg.ClickedVitalsRow({ by, value }),
	onVisitsRow: (by, value) => Msg.ClickedVisitsRow({ by, value }),
}

export const VercelProjectPageNoDeps = VercelProjectDef.make({
	init: ($) => $.set({ charts: {}, ...initFrame() }),
	update: {
		ClickedRetry: ($, { slots }) => $.run(RetryVercel.make({ slots })),
		ClickedRetryStatus: ($) => $.run(RefreshVercelStatus.make({})),
		ClickedBreakdownBy: ($, { by }) =>
			$.run(navigate($.props, { ...$.props.search, by: by === "path" ? undefined : by })),
		ClickedBreakdownStatus: ($, { status }) =>
			$.run(navigate($.props, { ...$.props.search, status: status ?? undefined })),
		ClickedBreakdownRow: ($, { value }) => {
			const search = $.props.search
			const by = search.by ?? "path"
			const isPicked = value === null || (search.filterBy === by && search.filterValue === value)
			return $.run(
				navigate(
					$.props,
					isPicked
						? { ...search, filterBy: undefined, filterValue: undefined }
						: { ...search, filterBy: by, filterValue: value },
				),
			)
		},
		ClickedFunctionRoute: ($, { route }) =>
			$.run(navigate($.props, { ...$.props.search, route: toggled(route, $.props.search.route) })),
		ClickedDependencyHost: ($, { host }) =>
			$.run(navigate($.props, { ...$.props.search, host: toggled(host, $.props.search.host) })),
		ClickedVitalsRow: ($, { by, value }) => {
			const search = $.props.search
			const isPicked = value === null || (search.vitalsBy === by && search.vitalsValue === value)
			return $.run(
				navigate(
					$.props,
					isPicked
						? { ...search, vitalsBy: undefined, vitalsValue: undefined }
						: { ...search, vitalsBy: by, vitalsValue: value },
				),
			)
		},
		ClickedVisitsRow: ($, { by, value }) => {
			const search = $.props.search
			const isPicked = value === null || (search.visitsBy === by && search.visitsValue === value)
			return $.run(
				navigate(
					$.props,
					isPicked
						? { ...search, visitsBy: undefined, visitsValue: undefined }
						: { ...search, visitsBy: by, visitsValue: value },
				),
			)
		},
		// The window re-reads up to now; a custom range cannot move, so its reads refetch too.
		ClickedReload: ($) => {
			const refreshVersion = $.model.refreshVersion + 1
			return $.evolve({ refreshVersion, isReloading: true })
				.run(RefreshVercel.make({}))
				.run(CompleteVercelProjectReloadSpin.make({ version: refreshVersion }))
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
	subscriptions: ($) => [
		// The rail draws on every tab.
		reportRails(CONTEXT_RAIL),
		reportBreadcrumbs(
			breadcrumbsOf(
				factsOf($.props.projectId, valueOf($.queries.status), valueOf($.queries.projects)).title,
			),
		),
	],
	view: (h, model) => {
		const props = h.props
		const queries = h.queries
		const timeZone = props.context.timeZone
		const window = windowOf(queries.window)
		const time: TimeSearch = linkTime(pickTimeSearch(props.search))
		const clock = { nowMs: window?.nowMs ?? 0, timeZone }
		const facts = factsOf(props.projectId, valueOf(queries.status), valueOf(queries.projects))
		const theme = AsyncResult.isSuccess(queries.chartRuntime) ? valueOf(queries.themeColors) : null
		const serviceMapHref = hrefOf(
			AppRoute.ServiceMap({ search: { ...time, focusService: facts.serviceName ?? facts.title } }),
		)
		const hero = Header(h, { projectId: props.projectId, ...facts, time, clock })
		const countOf = (tab: VercelProjectTab): number | string | undefined => {
			switch (tab) {
				case "functions":
					return valueOf(queries.functions)?.length
				case "builds":
					return valueOf(queries.deployments)?.length
				case "aiGateway": {
					const usage = valueOf(queries.aiGateway)
					return usage === null ? undefined : formatCost(usage.summary.costUsd)
				}
				default:
					return undefined
			}
		}
		const body = TabBody(h, {
			projectId: props.projectId,
			search: props.search,
			window: window?.window ?? null,
			reads: queries,
			theme,
			charts: model.charts,
			edgeP95Ms: facts.row?.p95DurationMs ?? null,
			time,
			clock,
			serviceMapHref,
			messages: MESSAGES,
		})
		return h.div.class("contents").children(
			DashboardPage(
				h,
				{
					titleContent: hero.title,
					tabs: TabStrip(h, {
						projectId: props.projectId,
						tab: tabOf(props.search),
						time,
						countOf,
					}),
					actions: HStack(h, { gap: "2", wrap: true }).children(
						...hero.links,
						FrameControls(h, {
							id: "vercel-project-time-range",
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
					),
					rightPanel: ProjectRail(h, {
						projectId: props.projectId,
						status: queries.status,
						functions: queries.functions,
						dependencies: queries.dependencies,
						deployments: queries.deployments,
						clock,
						serviceMapHref,
						onRetryStatus: Msg.ClickedRetryStatus(),
					}),
					rails: railSheetsOf(props, Msg.ClosedRailSheet()),
				},
				[VStack(h, { gap: "6", className: "min-w-0" }).children(hero.body, ...body)],
			),
		)
	},
})

export const VercelProjectPage = VercelProjectPageNoDeps.pipe(
	Component.provide([
		ResolveInfraWindow.layer,
		VercelStatus.layer,
		LoadChartRuntime.layer,
		ReadThemeColors.layer,
		ReadVercelDeployments.layer,
		ListVercelProjects.layer,
		ReadVercelRequestSeries.layer,
		ReadVercelLatencySeries.layer,
		ReadVercelBreakdown.layer,
		ReadVercelProjectDetail.layer,
		ReadVercelAiGateway.layer,
		ReadVercelFunctions.layer,
		ReadVercelFunctionSeries.layer,
		ReadVercelDependencies.layer,
		ReadVercelSpeedInsights.layer,
		ReadVercelWebAnalytics.layer,
		RefreshVercel.layer,
		RefreshVercelStatus.layer,
		RetryVercel.layer,
		...appRequestsLayer,
	]),
)
