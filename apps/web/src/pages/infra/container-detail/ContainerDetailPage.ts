// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** `/infra/containers/$containerName`: one container's stats and metric strips (Effect UI). */
import { Component, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { ChartRuntime } from "@maple/views/charts/chart-runtime"
import { INFRA_CHART_TOKENS } from "@maple/views/charts/infra-metric-series"
import * as Chart from "@maple/views/kit/charts/Chart"
import { LinkedCursorMessage } from "@maple/views/kit/charts/LinkedCursor"
import { Number as Num, Array as Arr, Predicate, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { bucketSecondsForRange } from "../kit/constants"
import { zoomSearchPatch } from "../../../kit/chart-zoom"
import { WIDEN_TIME_PRESET } from "../../../kit/time-controls"
import { pickTimeSearch, type TimeSearch } from "../../../kit/view-tabs"
import { AppRoute, hrefOf } from "../../../route"
import { InfraContainerSearch } from "../../../route/search"
import { idSource } from "../../../root/shell/source-link"
import { appRequestsLayer, Navigate, ShowToast } from "../../../app-requests"
import { reportBreadcrumbs, reportSource } from "../../../chrome"
import { nativePageProps } from "../../../context"
import { DashboardPage } from "../../../kit/DashboardPage"
import { HeroChip, PageHeroParts } from "../../../kit/InfraDetailParts"
import { rejectedRangeTitle, TimeSearchPatch } from "../../../kit/TimeRangePicker"
import { LoadChartRuntime, ReadThemeColors } from "../../../queries/chart-env"
import {
	ContainerMetric,
	ReadContainerSeries,
	ReadContainerSummary,
	ReadInstallIngestKey,
	RefreshInfra,
	ResolveInfraWindow,
	RetryContainerSummary,
} from "../../../queries/infra"
import { ClickableHeroChip, effectiveTimeSearch } from "../kit/DetailPivots"
import { InstallModal } from "../kit/InstallModal"
import {
	FrameControls,
	FrameFields,
	initFrame,
	pickedSearch,
	reloadSpin,
	resetSearch,
	windowArgs,
	windowOf,
} from "../kit/Frame"
import { valueOf } from "../kit/results"
import { MetricsArea, RightPanel, SummaryArea } from "./view"

export const DEFAULT_PRESET = "1h"

export const ContainerDetailProps = nativePageProps({
	containerName: Schema.String,
	search: InfraContainerSearch,
})
export type ContainerDetailProps = typeof ContainerDetailProps.Type

export const ContainerDetailMessage = UiSchema.TaggedEnum({
	ClickedRetrySummary: {},
	ClickedWidenRange: {},
	ClickedOpenInstall: {},
	ClosedInstall: {},
	GotLinkedCursor: { message: LinkedCursorMessage },
	GotChartMessage: { metric: ContainerMetric, message: Chart.Message },
	ClickedReload: {},
	CompletedReloadSpin: { version: Schema.Number },
	ClickedResetTimeRange: {},
	PickedTimeRange: { patch: TimeSearchPatch },
	RejectedTimeRange: { maxRangeSeconds: Schema.Number },
})
export type ContainerDetailMessage = typeof ContainerDetailMessage.Type

const ContainerDetailModel = Schema.Struct({
	charts: Schema.Record(Schema.String, Chart.Model),
	isInstallOpen: Schema.Boolean,
	...FrameFields,
})

export const CompleteContainerReloadSpin = reloadSpin("infra-container/CompleteReloadSpin", (version) =>
	ContainerDetailMessage.CompletedReloadSpin({ version }),
)

const seriesArgs = (
	props: ContainerDetailProps,
	window: AsyncResult.AsyncResult<
		{ readonly window: Readonly<{ startTime: string; endTime: string }> },
		unknown
	>,
	metric: ContainerMetric,
) =>
	AsyncResult.isSuccess(window)
		? {
				orgId: props.context.orgId,
				containerName: props.containerName,
				hostName: props.search.host,
				metric,
				...window.value.window,
				bucketSeconds: bucketSecondsForRange(
					window.value.window.startTime,
					window.value.window.endTime,
				),
			}
		: undefined

const ContainerDetailDef = Html.component({
	name: "ContainerDetailPage",
	props: ContainerDetailProps,
	model: ContainerDetailModel,
	message: ContainerDetailMessage,
	queries: {
		window: {
			query: ResolveInfraWindow,
			args: ({ props, model }) =>
				windowArgs(props.search, DEFAULT_PRESET, props.context.timeZone, model.refreshVersion),
		},
		summary: {
			query: ReadContainerSummary,
			args: ({ props, queries }) =>
				AsyncResult.isSuccess(queries.window)
					? {
							orgId: props.context.orgId,
							containerName: props.containerName,
							hostName: props.search.host,
							...queries.window.value.window,
						}
					: undefined,
		},
		cpu: {
			query: ReadContainerSeries,
			args: ({ props, queries }) => seriesArgs(props, queries.window, "cpu"),
		},
		memory_percent: {
			query: ReadContainerSeries,
			args: ({ props, queries }) => seriesArgs(props, queries.window, "memory_percent"),
		},
		memory_bytes: {
			query: ReadContainerSeries,
			args: ({ props, queries }) => seriesArgs(props, queries.window, "memory_bytes"),
		},
		network: {
			query: ReadContainerSeries,
			args: ({ props, queries }) => seriesArgs(props, queries.window, "network"),
		},
		disk_io: {
			query: ReadContainerSeries,
			args: ({ props, queries }) => seriesArgs(props, queries.window, "disk_io"),
		},
		// The charts paint once the chart library loaded and the theme's colours are read.
		chartRuntime: { query: LoadChartRuntime, args: () => ({}) },
		themeColors: { query: ReadThemeColors, args: () => ({ tokens: INFRA_CHART_TOKENS }) },
	},
})

export type H = Html.H<ContainerDetailMessage>

/** Infrastructure, Containers, then this container — preserving the active time window. */
export const breadcrumbsOf = (containerName: string, timeSearch: TimeSearch = {}) => [
	{ label: "Infrastructure", href: hrefOf(AppRoute.Infra({ search: timeSearch })) },
	{ label: "Containers", href: hrefOf(AppRoute.InfraContainers({ search: timeSearch })) },
	{ label: containerName },
]

const navigate = (containerName: string, search: ContainerDetailProps["search"]) =>
	Navigate.make({ url: hrefOf(AppRoute.InfraContainer({ containerName, search })), isReplace: false })

const INIT_CHART = Chart.init()

export const ContainerDetailPageNoDeps = ContainerDetailDef.make({
	init: ($) => $.set({ charts: {}, isInstallOpen: false, ...initFrame() }),
	update: {
		ClickedRetrySummary: ($) => $.run(RetryContainerSummary.make({})),
		ClickedWidenRange: ($) =>
			$.run(
				navigate($.props.containerName, {
					...$.props.search,
					startTime: undefined,
					endTime: undefined,
					timePreset: WIDEN_TIME_PRESET,
				}),
			),
		ClickedOpenInstall: ($) => $.evolve({ isInstallOpen: true }),
		ClosedInstall: ($) => $.evolve({ isInstallOpen: false }),
		GotLinkedCursor: ($, { message }) =>
			LinkedCursorMessage.match(message, {
				CompletedMountLinkedCursor: () => $.model,
				SelectedChartRange: (range) =>
					$.run(navigate($.props.containerName, { ...$.props.search, ...zoomSearchPatch(range) })),
			}),
		GotChartMessage: ($, { metric, message }) =>
			$.evolve({
				charts: {
					...$.model.charts,
					[metric]: Chart.update($.model.charts[metric] ?? INIT_CHART, message),
				},
			}),
		// The window re-reads up to now; a custom range cannot move, so its reads refetch too.
		ClickedReload: ($) => {
			const refreshVersion = Num.increment($.model.refreshVersion)
			return $.evolve({ refreshVersion, isReloading: true })
				.run(RefreshInfra.make({}))
				.run(CompleteContainerReloadSpin.make({ version: refreshVersion }))
		},
		CompletedReloadSpin: ($, { version }) =>
			version === $.model.refreshVersion ? $.evolve({ isReloading: false }) : $.model,
		ClickedResetTimeRange: ($) =>
			$.run(navigate($.props.containerName, resetSearch($.props.search, DEFAULT_PRESET))),
		PickedTimeRange: ($, { patch }) =>
			$.run(navigate($.props.containerName, pickedSearch($.props.search, patch))),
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
		reportBreadcrumbs(breadcrumbsOf($.props.containerName, pickTimeSearch($.props.search))),
		reportSource(idSource(valueOf($.queries.summary)?.sourceId ?? "")),
	],
	view: (h, model) => {
		const props = h.props
		const search = props.search
		const timeSearch = effectiveTimeSearch(search, DEFAULT_PRESET)
		const queries = h.queries
		const summary = valueOf(queries.summary)
		const hostName = summary?.hostName || search.host
		const hero = PageHeroParts(h, {
			kind: "Container",
			title: props.containerName,
			mono: true,
			description: "Container metrics from the Docker stats receiver.",
			meta: Arr.filter(
				[
					hostName
						? ClickableHeroChip(
								h,
								["host ", hostName],
								hrefOf(AppRoute.InfraHost({ hostName, search: timeSearch })),
							)
						: null,
					summary?.imageName ? HeroChip(h, ["image ", summary.imageName]) : null,
					summary?.runtime ? HeroChip(h, ["runtime ", summary.runtime]) : null,
				],
				Predicate.isNotNull,
			),
		})
		const isChartReady = AsyncResult.isSuccess(queries.chartRuntime)
		return h.div.class("contents").children(
			DashboardPage(
				h,
				{
					titleContent: hero.title,
					actions: FrameControls(h, {
						id: "infra-container-time-range",
						search,
						defaultPreset: DEFAULT_PRESET,
						window: windowOf(queries.window),
						isReloading: model.isReloading,
						isFailed: false,
						onReset: ContainerDetailMessage.ClickedResetTimeRange(),
						onReload: ContainerDetailMessage.ClickedReload(),
						onPick: (patch) => ContainerDetailMessage.PickedTimeRange({ patch }),
						onReject: (maxRangeSeconds) =>
							ContainerDetailMessage.RejectedTimeRange({ maxRangeSeconds }),
					}),
					rightPanel: RightPanel(h, {
						containerName: props.containerName,
						hostName,
						summary: queries.summary,
						timeSearch,
					}),
					gap: "md",
				},
				[
					hero.body,
					SummaryArea(h, queries.summary, search),
					MetricsArea(h, {
						containerName: props.containerName,
						hostName,
						timeSearch,
						summary,
						series: {
							cpu: queries.cpu,
							memory_percent: queries.memory_percent,
							memory_bytes: queries.memory_bytes,
							network: queries.network,
							disk_io: queries.disk_io,
						},
						charts: model.charts,
						initChart: INIT_CHART,
						theme:
							AsyncResult.isSuccess(queries.themeColors) && isChartReady
								? queries.themeColors.value
								: null,
						runtime: isChartReady ? ChartRuntime.Ready() : ChartRuntime.Loading(),
						timeZone: props.context.timeZone,
					}),
					InstallModal(h, {
						key: "infra-container-install",
						props: {
							id: "infra-container-install",
							orgId: props.context.orgId,
							defaultTab: "docker",
							open: model.isInstallOpen,
						},
						onEmit: { RequestedClose: () => ContainerDetailMessage.ClosedInstall() },
					}),
				],
			),
		)
	},
})

export const ContainerDetailPage = ContainerDetailPageNoDeps.pipe(
	Component.provide([
		ResolveInfraWindow.layer,
		ReadContainerSummary.layer,
		ReadContainerSeries.layer,
		ReadInstallIngestKey.layer,
		LoadChartRuntime.layer,
		ReadThemeColors.layer,
		RefreshInfra.layer,
		RetryContainerSummary.layer,
		...appRequestsLayer,
	]),
)
