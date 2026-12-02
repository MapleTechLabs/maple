// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** `/infra/supabase`: the organization's projects, or the connect on-ramp while none is connected. */
import { Component, Subscription, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import type { SupabaseIntegrationStatus, SupabaseLogIssuesResponse } from "@maple/domain/http"
import { countLabel, formatBytes, formatNumber, formatPercent, formatRate } from "@maple/ui/lib/format"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Alert, AlertAction, AlertDescription, AlertTitle } from "@maple/views/kit/Alert"
import { LinkButton } from "@maple/views/kit/Button"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Grid } from "@maple/views/kit/Grid"
import { Icon } from "@maple/views/kit/Icon"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { HStack } from "@maple/views/kit/Stack"
import { Array as Arr, Duration, Schema, Stream } from "effect"
import { AsyncResult } from "effect/reactivity"
import { pollTicks } from "../../../../data/poll"
import { FLEET_INSIGHTS_LIMIT } from "../../../../page/infra-integrations/supabase/data"
import { ERROR_RATE_LIMIT } from "../../../../page/infra-integrations/supabase/health"
import {
	fleetSummary,
	type ProjectView,
	projectViews,
} from "../../../../page/infra-integrations/supabase/list/derive"
import type {
	SupabaseFleetInsights,
	SupabaseProjectRow,
} from "../../../../page/infra-integrations/supabase/model"
import { MANAGE_HREF } from "../../../../page/infra-integrations/supabase/panel"
import { AppRoute, hrefOf } from "../../../../route"
import { InfraSupabaseSearch } from "../../../../route/search"
import { appRequestsLayer, Navigate, ShowToast } from "../../../app-requests"
import { reportSource } from "../../../chrome"
import { nativePageProps } from "../../../context"
import { DashboardPage } from "../../../kit/DashboardPage"
import { PageHeroParts } from "../../../kit/InfraDetailParts"
import { IntegrationNotConnected } from "../../../kit/IntegrationEmpty"
import { ListToolbar, ToolbarCount, ToolbarStat } from "../../../kit/ListToolbar"
import { rejectedRangeTitle, TimeSearchPatch } from "../../../kit/TimeRangePicker"
import { ResolveInfraWindow } from "../../../queries/infra"
import { SupabaseStatus } from "../../../queries/integrations"
import {
	ListSupabaseLogIssues,
	ListSupabaseProjects,
	ReadSupabaseFleetInsights,
	RefreshSupabase,
	RefreshSupabaseStatus,
	RetrySupabaseInsights,
	RetrySupabaseIssues,
} from "../../../queries/supabase"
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
import { SupabaseConnectCta } from "../supabase-kit/parts"
import { AdvisorsPanel, IssuesPanel } from "./SupabasePanels"
import { SupabaseTable, SupabaseTableLoading } from "./SupabaseTable"

export const DEFAULT_PRESET = "6h"

/** Re-reads while a switched-on project has no metrics yet, so its first scrape shows up unaided. */
const WAITING_REFRESH = Duration.seconds(30)

export const SupabaseListProps = nativePageProps({ search: InfraSupabaseSearch })
type SupabaseListProps = typeof SupabaseListProps.Type
type Search = SupabaseListProps["search"]

export const SupabaseListMessage = UiSchema.TaggedEnum({
	TickedWaitingRefresh: {},
	ClickedRetryProjects: {},
	ClickedRetryStatus: {},
	ClickedRetryIssues: {},
	ClickedRetryInsights: {},
	ClickedReload: {},
	CompletedReloadSpin: { version: Schema.Number },
	ClickedResetTimeRange: {},
	PickedTimeRange: { patch: TimeSearchPatch },
	RejectedTimeRange: { maxRangeSeconds: Schema.Number },
})
type Msg = typeof SupabaseListMessage.Type

export const CompleteSupabaseReloadSpin = reloadSpin("supabase-list/CompleteReloadSpin", (version) =>
	SupabaseListMessage.CompletedReloadSpin({ version }),
)

const connectedOf = (status: SupabaseIntegrationStatus | null) =>
	status !== null && status.connected ? status : null

const SupabaseListDef = Html.component({
	name: "SupabaseListPage",
	props: SupabaseListProps,
	model: Schema.Struct(FrameFields),
	message: SupabaseListMessage,
	queries: {
		window: {
			query: ResolveInfraWindow,
			args: ({ props, model }) =>
				windowArgs(props.search, DEFAULT_PRESET, props.context.timeZone, model.refreshVersion),
		},
		status: { query: SupabaseStatus, args: ({ props }) => ({ orgId: props.context.orgId }) },
		// Metrics and log issues follow the window alone, so they load beside the status.
		projects: {
			query: ListSupabaseProjects,
			args: ({ props, queries }) =>
				AsyncResult.isSuccess(queries.window)
					? { orgId: props.context.orgId, ...queries.window.value.window }
					: undefined,
		},
		issues: {
			query: ListSupabaseLogIssues,
			args: ({ props, queries }) =>
				AsyncResult.isSuccess(queries.window)
					? { orgId: props.context.orgId, ...queries.window.value.window }
					: undefined,
		},
		// Advisors fan out over the connected organization's first projects, so they wait for it.
		insights: {
			query: ReadSupabaseFleetInsights,
			args: ({ props, queries }) => {
				const status = connectedOf(valueOf(queries.status))
				return AsyncResult.isSuccess(queries.window) && status !== null
					? {
							orgId: props.context.orgId,
							refs: Arr.map(
								status.projects.slice(0, FLEET_INSIGHTS_LIMIT),
								(project) => project.ref,
							),
						}
					: undefined
			},
		},
	},
})

type H = Html.H<Msg>

const navigate = (search: Search) =>
	Navigate.make({ url: hrefOf(AppRoute.InfraSupabase({ search })), isReplace: false })

const Loading = (h: H) =>
	h.div
		.class("space-y-4")
		.children(
			ListToolbar(h, { trailing: [Skeleton(h, { className: "h-4 w-96" })] }),
			SupabaseTableLoading(h),
		)

const LOGS_OFF = "Turn on logs for a project to count it"

/** The fleet's figures as toolbar readouts, the first unhealthy reason beside the health count. */
const SummaryToolbar = (h: H, views: ReadonlyArray<ProjectView>) => {
	const summary = fleetSummary(views)
	const more = summary.unhealthyCount > 1 ? ` and ${summary.unhealthyCount - 1} more` : ""
	return ListToolbar(h, {
		trailing: [
			ToolbarStat(h, {
				value: `${summary.healthy} of ${summary.total}`,
				label: "healthy",
				dot: summary.unhealthyCount > 0 ? "warn" : "ok",
			}),
			...(summary.firstReason === null
				? []
				: [ToolbarCount(h).children(`${summary.firstReason}${more}`)]),
			...(summary.firstReason === null && summary.unknown > 0
				? [ToolbarStat(h, { value: String(summary.unknown), label: "without metrics" })]
				: []),
			...(summary.hasLogs
				? [
						ToolbarStat(h, { value: formatNumber(summary.requests), label: "API requests" }),
						ToolbarStat(h, {
							value: formatPercent(summary.errorRate5xx),
							label: "5xx",
							dot: summary.errorRate5xx >= ERROR_RATE_LIMIT ? "crit" : undefined,
						}),
						ToolbarStat(h, { value: formatRate(summary.requestsPerMinute), label: "req/min" }),
						ToolbarStat(h, {
							value: formatNumber(summary.issues),
							label: `errors and warnings across ${countLabel(summary.issueProjects, "project")}`,
						}),
					]
				: [ToolbarCount(h).children(LOGS_OFF)]),
			ToolbarStat(h, {
				value: formatBytes(summary.dbSize),
				label: `stored across ${countLabel(summary.databases, "database")}`,
			}),
		],
	})
}

const RevokedNotice = (h: H) =>
	Alert(h, { variant: "warn" }).children(
		Icon(h, "AlertWarningIcon"),
		AlertTitle(h).children("Supabase access was revoked"),
		AlertDescription(h).children(
			"Discovery, metrics and logs are paused. Reconnect the organization to resume.",
		),
		AlertAction(h).children(
			LinkButton(h, { size: "sm", variant: "outline", href: MANAGE_HREF }, ["Reconnect"]),
		),
	)

type ViewState = Readonly<{
	search: Search
	issues: AsyncResult.AsyncResult<SupabaseLogIssuesResponse, LoadFailure>
	insights: AsyncResult.AsyncResult<SupabaseFleetInsights, LoadFailure>
}>

const Overview = (
	h: H,
	state: ViewState,
	status: SupabaseIntegrationStatus,
	rows: ReadonlyArray<SupabaseProjectRow>,
	isWaiting: boolean,
) => {
	const views = projectViews(status, rows)
	if (views.length === 0)
		return IntegrationNotConnected(h, {
			icon: Icon(h, "SupabaseIcon", { size: 16 }),
			title: "No Supabase projects yet",
			description:
				"Projects in the connected organization show up here. Create one in Supabase, then sync.",
			integration: "supabase",
			actionLabel: "Check the connection",
			actionVariant: "outline",
		})
	const names = new Map(Arr.map(views, (view) => [view.ref, view.displayName]))
	return h.div.class("space-y-4").children(
		status.revoked && RevokedNotice(h),
		SummaryToolbar(h, views),
		SupabaseTable(h, views, isWaiting),
		Grid(h, { cols: 1, lg: 2, gap: "4" }).children(
			IssuesPanel(h, {
				issues: state.issues,
				search: state.search,
				names,
				hasLogs: Arr.some(views, (view) => view.logsEnabled),
				onRetry: SupabaseListMessage.ClickedRetryIssues(),
			}),
			AdvisorsPanel(h, {
				insights: state.insights,
				names,
				total: status.projects.length,
				onRetry: SupabaseListMessage.ClickedRetryInsights(),
			}),
		),
	)
}

const ProjectsError = (h: H, failure: LoadFailure) =>
	ErrorState(h, {
		failure,
		title: "Couldn't load Supabase metrics",
		onRetry: SupabaseListMessage.ClickedRetryProjects(),
	})

const ProjectsView = (
	h: H,
	state: ViewState,
	status: SupabaseIntegrationStatus,
	projects: AsyncResult.AsyncResult<ReadonlyArray<SupabaseProjectRow>, LoadFailure>,
) =>
	AsyncResult.matchWithError(projects, {
		onInitial: () => Loading(h),
		onError: (failure) => ProjectsError(h, failure),
		onDefect: (defect) => ProjectsError(h, toLoadFailure(defect)),
		onSuccess: ({ value, waiting }) => Overview(h, state, status, value, waiting),
	})

/** Not connected is the on-ramp: no placeholder data, ever. Keeps the last status when a refetch fails. */
const StatusView = (
	h: H,
	state: ViewState,
	status: AsyncResult.AsyncResult<SupabaseIntegrationStatus, LoadFailure>,
	projects: AsyncResult.AsyncResult<ReadonlyArray<SupabaseProjectRow>, LoadFailure>,
) => {
	const loaded = valueOf(status)
	if (loaded !== null)
		return loaded.connected
			? ProjectsView(h, state, loaded, projects)
			: SupabaseConnectCta(h, loaded.configured)
	const failed = (failure: LoadFailure) =>
		ErrorState(h, {
			failure,
			title: "Couldn't load the Supabase integration",
			onRetry: SupabaseListMessage.ClickedRetryStatus(),
		})
	return AsyncResult.matchWithError(status, {
		onInitial: () => Loading(h),
		onError: failed,
		onDefect: (defect) => failed(toLoadFailure(defect)),
		onSuccess: () => Loading(h),
	})
}

/** "Acme organization · 4 projects · metrics and logs every minute", once connected. */
const descriptionOf = (status: SupabaseIntegrationStatus | null): string => {
	if (status === null || !status.connected)
		return "CPU, memory, disk, Postgres health, API traffic and logs for each Supabase project."
	const org = status.organization
	return Arr.join(
		[
			...(org === null ? [] : [`${org.name} organization`]),
			countLabel(status.projects.length, "project"),
			"metrics and logs every minute",
		],
		" · ",
	)
}

const isWaitingOnScrape = (
	status: SupabaseIntegrationStatus | null,
	projects: AsyncResult.AsyncResult<ReadonlyArray<SupabaseProjectRow>, LoadFailure>,
): boolean =>
	status !== null &&
	status.connected &&
	!status.revoked &&
	AsyncResult.isSuccess(projects) &&
	Arr.some(projectViews(status, projects.value), (project) => project.collection === "waiting")

export const SupabaseListPageNoDeps = SupabaseListDef.make({
	init: ($) => $.set(initFrame()),
	update: {
		TickedWaitingRefresh: ($) => $.run(RefreshSupabase.make({})).run(RefreshSupabaseStatus.make({})),
		ClickedRetryProjects: ($) => $.run(RefreshSupabase.make({})),
		ClickedRetryStatus: ($) => $.run(RefreshSupabaseStatus.make({})),
		ClickedRetryIssues: ($) => $.run(RetrySupabaseIssues.make({})),
		ClickedRetryInsights: ($) => $.run(RetrySupabaseInsights.make({})),
		// The window re-reads up to now; a custom range cannot move, so its reads refetch too.
		ClickedReload: ($) => {
			const refreshVersion = $.model.refreshVersion + 1
			return $.evolve({ refreshVersion, isReloading: true })
				.run(RefreshSupabase.make({}))
				.run(CompleteSupabaseReloadSpin.make({ version: refreshVersion }))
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
	},
	subscriptions: ($) => [
		reportSource({ _tag: "Platform", platform: "supabase" }),
		Subscription.make(
			"supabase-waiting-refresh",
			isWaitingOnScrape(valueOf($.queries.status), $.queries.projects),
			(waiting) =>
				waiting
					? pollTicks(WAITING_REFRESH).pipe(
							Stream.map(() => SupabaseListMessage.TickedWaitingRefresh()),
						)
					: Stream.empty,
		),
	],
	view: (h, model) => {
		const props = h.props
		const queries = h.queries
		const search = props.search
		return DashboardPage(
			h,
			{
				gap: "lg",
				titleContent: PageHeroParts(h, {
					title: "Supabase",
					description: descriptionOf(valueOf(queries.status)),
				}).title,
				actions: HStack(h, { gap: "2", wrap: true }).children(
					LinkButton(h, { size: "sm", variant: "outline", href: MANAGE_HREF }, ["Manage projects"]),
					FrameControls(h, {
						id: "supabase-time-range",
						search,
						defaultPreset: DEFAULT_PRESET,
						window: windowOf(queries.window),
						isReloading: model.isReloading,
						isFailed: false,
						onReset: SupabaseListMessage.ClickedResetTimeRange(),
						onReload: SupabaseListMessage.ClickedReload(),
						onPick: (patch) => SupabaseListMessage.PickedTimeRange({ patch }),
						onReject: (maxRangeSeconds) =>
							SupabaseListMessage.RejectedTimeRange({ maxRangeSeconds }),
					}),
				),
			},
			[
				StatusView(
					h,
					{ search, issues: queries.issues, insights: queries.insights },
					queries.status,
					queries.projects,
				),
			],
		)
	},
})

export const SupabaseListPage = SupabaseListPageNoDeps.pipe(
	Component.provide([
		ResolveInfraWindow.layer,
		SupabaseStatus.layer,
		ListSupabaseProjects.layer,
		ListSupabaseLogIssues.layer,
		ReadSupabaseFleetInsights.layer,
		RefreshSupabase.layer,
		RefreshSupabaseStatus.layer,
		RetrySupabaseIssues.layer,
		RetrySupabaseInsights.layer,
		...appRequestsLayer,
	]),
)
