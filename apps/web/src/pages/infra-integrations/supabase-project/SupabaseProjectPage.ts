// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** `/infra/supabase/$projectRef`: one project's health, traffic, callers and Postgres; a new ref is a new instance. */
import { Component, UiSchema, type View } from "effect/ui"
import { Html } from "effect/ui/html"
import type { SupabaseIntegrationStatus } from "@maple/domain/http"
import { toEpochMs } from "@maple/ui/lib/time-format"
import { BAR_CHART_TOKENS } from "@maple/views/charts/bar-chart"
import * as Chart from "@maple/views/charts/chart"
import { LinkedCursorMessage } from "@maple/views/kit/charts/LinkedCursor"
import { chartBucketSeconds, INFRA_CHART_TOKENS } from "@maple/views/charts/infra-metric-series"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { LinkButton } from "@maple/views/kit/Button"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Icon } from "@maple/views/kit/Icon"
import { HStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { Number as Num, Array as Arr, Option, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import type { SupabaseProjectRow, SupabaseProjectTimeseriesRow } from "../model/supabase/model"
import { type HealthStrip as Strip, healthStrip } from "./derive"
import { projectHealth } from "../model/supabase/health"
import { supabaseDashboardHref, supabaseLogsHref } from "../model/supabase/links"
import { PROVIDERS } from "../../../kit/providers"
import { zoomSearchPatch } from "../../../kit/chart-zoom"
import { AppRoute, hrefOf } from "../../../route"
import { InfraSupabaseProjectSearch } from "../../../route/search"
import { appRequestsLayer, Navigate, ShowToast } from "../../../app-requests"
import { reportBreadcrumbs, reportSource } from "../../../chrome"
import { nativePageProps } from "../../../context"
import { DashboardPage } from "../../../kit/DashboardPage"
import { PageHeroParts } from "../../../kit/InfraDetailParts"
import { IntegrationNotConnected } from "../../../kit/IntegrationEmpty"
import { RelativeTime } from "../../../kit/RelativeTime"
import { rejectedRangeTitle, TimeSearchPatch } from "../../../kit/TimeRangePicker"
import type { SparkWindow } from "../../../kit/WindowSparkline"
import { LoadChartRuntime, ReadThemeColors } from "../../../queries/chart-env"
import { ResolveInfraWindow } from "../../../queries/infra"
import { SupabaseStatus } from "../../../queries/integrations"
import { ListSupabaseLogIssues, ListSupabaseProjects } from "../../../queries/supabase"
import {
	ListSupabaseProjectCallers,
	ProjectSection,
	ReadSupabaseApiTopPaths,
	ReadSupabaseApiTraffic,
	ReadSupabaseProjectInsights,
	ReadSupabaseProjectTimeseries,
	RefreshSupabaseProject,
	RetrySupabaseProjectSection,
} from "../../../queries/supabase-project"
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
import { HealthPill } from "../supabase-kit/parts"
import { AttentionPanel } from "./AttentionPanel"
import { CallersPanel } from "./CallersPanel"
import { HealthStrip, HealthStripLoading } from "./HealthStrip"
import { IssuesPanel } from "./IssuesPanel"
import { PostgresRow } from "./PostgresRow"
import { TrafficPanel } from "./TrafficPanel"

export const DEFAULT_PRESET = "6h"

export const SupabaseProjectProps = nativePageProps({
	projectRef: Schema.String,
	search: InfraSupabaseProjectSearch,
})
export type SupabaseProjectProps = typeof SupabaseProjectProps.Type
export type Search = SupabaseProjectProps["search"]

export const SupabaseProjectMessage = UiSchema.TaggedEnum({
	ClickedRetry: { section: ProjectSection },
	ClickedToggleTopPaths: {},
	ClickedReload: {},
	CompletedReloadSpin: { version: Schema.Number },
	ClickedResetTimeRange: {},
	PickedTimeRange: { patch: TimeSearchPatch },
	RejectedTimeRange: { maxRangeSeconds: Schema.Number },
	GotLinkedCursor: { message: LinkedCursorMessage },
	GotChartMessage: { chartId: Schema.String, message: Chart.Message },
})
export type Msg = typeof SupabaseProjectMessage.Type

export const CompleteSupabaseProjectReloadSpin = reloadSpin(
	"supabase-project/CompleteReloadSpin",
	(version) => SupabaseProjectMessage.CompletedReloadSpin({ version }),
)

const THEME_TOKENS = [...INFRA_CHART_TOKENS, ...BAR_CHART_TOKENS]

type Window = Readonly<{ startTime: string; endTime: string }>

const bucketSecondsOf = (window: Window) =>
	Num.ReducerMax.combine(60, chartBucketSeconds(window.startTime, window.endTime))

/** A windowed read's args: the project, the window, and (for the bucketed reads) the bucket width. */
const projectArgs = (props: SupabaseProjectProps, window: Window) => ({
	orgId: props.context.orgId,
	startTime: window.startTime,
	endTime: window.endTime,
	projectRef: props.projectRef,
})

const bucketedArgs = (props: SupabaseProjectProps, window: Window) => ({
	...projectArgs(props, window),
	bucketSeconds: bucketSecondsOf(window),
})

export const SupabaseProjectDef = Html.component({
	name: "SupabaseProjectPage",
	props: SupabaseProjectProps,
	model: Schema.Struct({
		charts: Schema.Record(Schema.String, Chart.Model),
		isTopPathsOpen: Schema.Boolean,
		...FrameFields,
	}),
	message: SupabaseProjectMessage,
	queries: {
		window: {
			query: ResolveInfraWindow,
			args: ({ props, model }) =>
				windowArgs(props.search, DEFAULT_PRESET, props.context.timeZone, model.refreshVersion),
		},
		// The status only shapes what the page says; no read waits for it.
		status: { query: SupabaseStatus, args: ({ props }) => ({ orgId: props.context.orgId }) },
		// Polled on Supabase's schedule, not windowed: asked at entry.
		insights: {
			query: ReadSupabaseProjectInsights,
			args: ({ props }) => ({ orgId: props.context.orgId, projectRef: props.projectRef }),
		},
		// The project's summary row comes from the fleet read, like the list's.
		projects: {
			query: ListSupabaseProjects,
			args: ({ props, queries }) =>
				AsyncResult.isSuccess(queries.window)
					? { orgId: props.context.orgId, ...queries.window.value.window }
					: undefined,
		},
		timeseries: {
			query: ReadSupabaseProjectTimeseries,
			args: ({ props, queries }) =>
				AsyncResult.isSuccess(queries.window)
					? bucketedArgs(props, queries.window.value.window)
					: undefined,
		},
		traffic: {
			query: ReadSupabaseApiTraffic,
			args: ({ props, queries }) =>
				AsyncResult.isSuccess(queries.window)
					? bucketedArgs(props, queries.window.value.window)
					: undefined,
		},
		topPaths: {
			query: ReadSupabaseApiTopPaths,
			args: ({ props, queries }) =>
				AsyncResult.isSuccess(queries.window)
					? projectArgs(props, queries.window.value.window)
					: undefined,
		},
		callers: {
			query: ListSupabaseProjectCallers,
			args: ({ props, queries }) =>
				AsyncResult.isSuccess(queries.window)
					? bucketedArgs(props, queries.window.value.window)
					: undefined,
		},
		issues: {
			query: ListSupabaseLogIssues,
			args: ({ props, queries }) =>
				AsyncResult.isSuccess(queries.window)
					? {
							orgId: props.context.orgId,
							...queries.window.value.window,
							projectRef: props.projectRef,
						}
					: undefined,
		},
		// The charts paint once the chart library loaded and the theme's colours are read.
		chartRuntime: { query: LoadChartRuntime, args: () => ({}) },
		themeColors: { query: ReadThemeColors, args: () => ({ tokens: THEME_TOKENS }) },
	},
})

export type H = Html.H<Msg>
export type DiscoveredProject = SupabaseIntegrationStatus["projects"][number]

/** The project as discovery lists it, once the status loaded. */
export const discoveredOf = (
	status: SupabaseIntegrationStatus | null,
	projectRef: string,
): DiscoveredProject | null =>
	status === null
		? null
		: Option.getOrNull(Arr.findFirst(status.projects, (project) => project.ref === projectRef))

/** The project's summary row in the fleet read, once loaded. */
export const summaryOf = (
	rows: ReadonlyArray<SupabaseProjectRow> | null,
	projectRef: string,
): SupabaseProjectRow | null =>
	rows === null ? null : Option.getOrNull(Arr.findFirst(rows, (row) => row.projectRef === projectRef))

export const titleOf = (project: DiscoveredProject | null, projectRef: string): string =>
	project === null || project.name === "" ? projectRef : project.name

/** The logs page filtered to this project's polled logs, over the same time range. */
export const projectLogsHref = (search: Search, projectRef: string): string =>
	supabaseLogsHref(search, projectRef)

/** The sparklines' x axis: the page's window, at the timeseries' bucket width. */
export const sparkWindowOf = (window: Window | null): SparkWindow | null =>
	window === null
		? null
		: {
				startMs: toEpochMs(window.startTime),
				endMs: toEpochMs(window.endTime),
				bucketMs: Num.multiply(bucketSecondsOf(window), 1000),
			}

const EMPTY_WINDOW: SparkWindow = { startMs: 0, endMs: 0, bucketMs: 0 }

/** The timeseries' strip figures, once it loaded with at least one bucket. */
export const stripOf = (rows: ReadonlyArray<SupabaseProjectTimeseriesRow> | null): Strip | null =>
	rows === null ? null : (healthStrip(rows) ?? null)

/** Nothing scraped in the window: says why, and where the switch is. */
const NoMetrics = (h: H, project: DiscoveredProject | null) =>
	IntegrationNotConnected(h, {
		icon: Icon(h, "SupabaseIcon", { size: 16 }),
		title: "No metrics for this project in this window",
		description:
			project !== null && !project.metricsEnabled
				? "Metrics collection is off for this project. Turn on Metrics to start scraping it."
				: "Maple scrapes every minute once Metrics is on. Try a wider time range, or check the connection.",
		integration: "supabase",
		actionLabel: "Manage projects",
		actionVariant: "outline",
	})

/** The strip: loading, the failure (a failed refetch keeps any buckets), no metrics, or the tiles. */
export const StripView = (
	h: H,
	timeseries: AsyncResult.AsyncResult<ReadonlyArray<SupabaseProjectTimeseriesRow>, LoadFailure>,
	options: Readonly<{ project: DiscoveredProject | null; window: Window | null; timeZone: string }>,
) => {
	const failed = (failure: LoadFailure) =>
		ErrorState(h, {
			failure,
			title: "Couldn't load project metrics",
			onRetry: SupabaseProjectMessage.ClickedRetry({ section: "timeseries" }),
		})
	const strip = (rows: ReadonlyArray<SupabaseProjectTimeseriesRow>) => {
		const figures = stripOf(rows)
		return figures === null || rows.length === 0
			? NoMetrics(h, options.project)
			: HealthStrip(h, figures, sparkWindowOf(options.window) ?? EMPTY_WINDOW, options.timeZone)
	}
	const stale = valueOf(timeseries)
	return AsyncResult.matchWithError(timeseries, {
		onInitial: () => HealthStripLoading(h),
		onError: (failure) => (stale === null || stale.length === 0 ? failed(failure) : strip(stale)),
		onDefect: (defect) => failed(toLoadFailure(defect)),
		onSuccess: ({ value }) => strip(value),
	})
}

const INIT_CHART = Chart.init()

const navigate = (projectRef: string, search: Search) =>
	Navigate.make({ url: hrefOf(AppRoute.InfraSupabaseProject({ projectRef, search })), isReplace: false })

/** "eu-west-1 · Scraped 23s ago": the region and the latest sample. */
const HeroMeta = (
	h: H,
	project: DiscoveredProject | null,
	summary: SupabaseProjectRow | null,
	clock: Readonly<{ nowMs: number; timeZone: string }>,
) => {
	const parts: ReadonlyArray<View.Content<Msg> | string> = [
		...(project === null || project.region === "" ? [] : [project.region]),
		...(summary === null || summary.lastSeen === ""
			? []
			: [RelativeTime(h, { value: summary.lastSeen, ...clock, prefix: "Scraped" })]),
	]
	return parts.length === 0
		? []
		: [
				Typography(h, { size: "xs", tone: "muted", mono: true, as: "p" }).children(
					...Arr.flatMap(parts, (part, index) => (index === 0 ? [part] : [" · ", part])),
				),
			]
}

const HeroActions = (h: H, props: SupabaseProjectProps, project: DiscoveredProject | null) => [
	...(project?.logsEnabled === true
		? [
				LinkButton(
					h,
					{ size: "sm", variant: "outline", href: projectLogsHref(props.search, props.projectRef) },
					["View logs"],
				),
			]
		: []),
	LinkButton(h, { size: "sm", variant: "outline", href: supabaseDashboardHref(props.projectRef) }, [
		"Open in Supabase",
		Icon(h, "ExternalLinkIcon", { size: 14 }),
	]).attrs({ target: "_blank", rel: "noopener noreferrer" }),
]

const retry = (section: ProjectSection) => SupabaseProjectMessage.ClickedRetry({ section })

export const SupabaseProjectPageNoDeps = SupabaseProjectDef.make({
	init: ($) => $.set({ charts: {}, isTopPathsOpen: false, ...initFrame() }),
	update: {
		ClickedRetry: ($, { section }) => $.run(RetrySupabaseProjectSection.make({ section })),
		ClickedToggleTopPaths: ($) => $.evolve({ isTopPathsOpen: !$.model.isTopPathsOpen }),
		// The window re-reads up to now; a custom range cannot move, so its reads refetch too.
		ClickedReload: ($) => {
			const refreshVersion = Num.increment($.model.refreshVersion)
			return $.evolve({ refreshVersion, isReloading: true })
				.run(RefreshSupabaseProject.make({}))
				.run(CompleteSupabaseProjectReloadSpin.make({ version: refreshVersion }))
		},
		CompletedReloadSpin: ($, { version }) =>
			version === $.model.refreshVersion ? $.evolve({ isReloading: false }) : $.model,
		ClickedResetTimeRange: ($) =>
			$.run(navigate($.props.projectRef, resetSearch($.props.search, DEFAULT_PRESET))),
		PickedTimeRange: ($, { patch }) =>
			$.run(navigate($.props.projectRef, pickedSearch($.props.search, patch))),
		RejectedTimeRange: ($, { maxRangeSeconds }) =>
			$.run(
				ShowToast.make({
					type: "error",
					title: rejectedRangeTitle(maxRangeSeconds),
					description: "",
				}),
			),
		GotLinkedCursor: ($, { message }) =>
			LinkedCursorMessage.match(message, {
				CompletedMountLinkedCursor: () => $.model,
				SelectedChartRange: (range) =>
					$.run(navigate($.props.projectRef, { ...$.props.search, ...zoomSearchPatch(range) })),
			}),
		GotChartMessage: ($, { chartId, message }) =>
			$.evolve({
				charts: {
					...$.model.charts,
					[chartId]: Chart.update($.model.charts[chartId] ?? INIT_CHART, message),
				},
			}),
	},
	subscriptions: ($) => [
		reportBreadcrumbs([
			{ label: "Infrastructure", href: "/infra" },
			{ label: PROVIDERS.supabase.name, href: PROVIDERS.supabase.infraHref },
			{
				label: titleOf(
					discoveredOf(valueOf($.queries.status), $.props.projectRef),
					$.props.projectRef,
				),
			},
		]),
		reportSource({ _tag: "Platform", platform: "supabase" }),
	],
	view: (h, model) => {
		const props = h.props
		const queries = h.queries
		const timeZone = props.context.timeZone
		const frame = windowOf(queries.window)
		const window = frame?.window ?? null
		const clock = { nowMs: frame?.nowMs ?? 0, timeZone }
		const project = discoveredOf(valueOf(queries.status), props.projectRef)
		const summary = summaryOf(valueOf(queries.projects), props.projectRef)
		const strip = stripOf(valueOf(queries.timeseries))
		const theme =
			AsyncResult.isSuccess(queries.themeColors) && AsyncResult.isSuccess(queries.chartRuntime)
				? queries.themeColors.value
				: null
		const isLogsEnabled = project?.logsEnabled === true
		const hero = PageHeroParts(h, {
			kind: "Project",
			title: titleOf(project, props.projectRef),
			trailing: AsyncResult.isSuccess(queries.status)
				? HealthPill(
						h,
						projectHealth(
							project?.status ?? null,
							summary,
							AsyncResult.isInitial(queries.projects),
						),
					)
				: undefined,
			meta: HeroMeta(h, project, summary, clock),
		})
		const controls = FrameControls(h, {
			id: "supabase-project-time-range",
			search: props.search,
			defaultPreset: DEFAULT_PRESET,
			window: frame,
			isReloading: model.isReloading,
			isFailed: false,
			onReset: SupabaseProjectMessage.ClickedResetTimeRange(),
			onReload: SupabaseProjectMessage.ClickedReload(),
			onPick: (patch) => SupabaseProjectMessage.PickedTimeRange({ patch }),
			onReject: (maxRangeSeconds) => SupabaseProjectMessage.RejectedTimeRange({ maxRangeSeconds }),
		})
		return h.div.class("contents").children(
			DashboardPage(
				h,
				{
					gap: "md",
					titleContent: hero.title,
					actions: HStack(h, { gap: "2", wrap: true }).children(
						...HeroActions(h, props, project),
						controls,
					),
				},
				[
					hero.body,
					StripView(h, queries.timeseries, { project, window, timeZone }),
					h.div.class("grid grid-cols-1 gap-4 lg:grid-cols-3").children(
						TrafficPanel(h, {
							traffic: queries.traffic,
							topPaths: queries.topPaths,
							isTopPathsOpen: model.isTopPathsOpen,
							isLogsEnabled,
							theme,
							chart: model.charts.traffic ?? INIT_CHART,
							timeZone,
							nowMs: clock.nowMs,
							onChart: (message) =>
								SupabaseProjectMessage.GotChartMessage({ chartId: "traffic", message }),
							onToggleTopPaths: SupabaseProjectMessage.ClickedToggleTopPaths(),
							onRetryTraffic: retry("traffic"),
							onRetryTopPaths: retry("topPaths"),
						}),
						AttentionPanel(h, {
							insights: queries.insights,
							issues: queries.issues,
							strip,
							timeZone,
							onRetryInsights: retry("insights"),
							onRetryIssues: retry("issues"),
						}),
					),
					CallersPanel(h, {
						callers: queries.callers,
						search: props.search,
						spark: sparkWindowOf(window),
						onRetry: retry("callers"),
					}),
					PostgresRow(h, {
						timeseries: queries.timeseries,
						insights: queries.insights,
						theme,
						charts: model.charts,
						initChart: INIT_CHART,
						onChart: (chartId, message) =>
							SupabaseProjectMessage.GotChartMessage({ chartId, message }),
						onLinkedCursor: (message) => SupabaseProjectMessage.GotLinkedCursor({ message }),
						limit: strip?.connections.limit ?? null,
						clock,
						onRetryTimeseries: retry("timeseries"),
						onRetryInsights: retry("insights"),
					}),
					IssuesPanel(h, {
						issues: queries.issues,
						timeZone,
						nowMs: clock.nowMs,
						isLogsEnabled,
						logsHref: projectLogsHref(props.search, props.projectRef),
						onRetry: retry("issues"),
					}),
				],
			),
		)
	},
})

export const SupabaseProjectPage = SupabaseProjectPageNoDeps.pipe(
	Component.provide([
		ResolveInfraWindow.layer,
		SupabaseStatus.layer,
		ListSupabaseProjects.layer,
		ListSupabaseLogIssues.layer,
		ReadSupabaseProjectTimeseries.layer,
		ReadSupabaseApiTraffic.layer,
		ReadSupabaseApiTopPaths.layer,
		ListSupabaseProjectCallers.layer,
		ReadSupabaseProjectInsights.layer,
		RetrySupabaseProjectSection.layer,
		RefreshSupabaseProject.layer,
		LoadChartRuntime.layer,
		ReadThemeColors.layer,
		...appRequestsLayer,
	]),
)
