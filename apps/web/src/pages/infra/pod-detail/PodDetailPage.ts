// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** `/infra/kubernetes/pods/$podName`: one pod's limits, metric strips and restarts (Effect UI). */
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
import { kubernetesBreadcrumbs } from "../../../kit/view-tabs"
import { AppRoute, hrefOf } from "../../../route"
import { InfraKubernetesPodSearch } from "../../../route/search"
import { idSource } from "../../../root/shell/source-link"
import { appRequestsLayer, Navigate, ShowToast } from "../../../app-requests"
import { reportBreadcrumbs, reportSource } from "../../../chrome"
import { nativePageProps } from "../../../context"
import { DashboardPage } from "../../../kit/DashboardPage"
import { HeroChip, PageHeroParts } from "../../../kit/InfraDetailParts"
import { rejectedRangeTitle, TimeSearchPatch } from "../../../kit/TimeRangePicker"
import { LoadChartRuntime, ReadThemeColors } from "../../../queries/chart-env"
import { ReadInstallIngestKey, RefreshInfra, ResolveInfraWindow } from "../../../queries/infra"
import {
	PodMetric,
	ReadPodRestarts,
	ReadPodSeries,
	ReadPodSummary,
	RetryPodSummary,
} from "../../../queries/kubernetes"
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
import { ContainerRestarts, MetricsArea, podWorkloadOf, RightPanel, SummaryArea } from "./view"

export const DEFAULT_PRESET = "1h"

export const PodDetailProps = nativePageProps({ podName: Schema.String, search: InfraKubernetesPodSearch })
export type PodDetailProps = typeof PodDetailProps.Type

export const PodDetailMessage = UiSchema.TaggedEnum({
	ClickedRetrySummary: {},
	ClickedOpenInstall: {},
	ClosedInstall: {},
	GotLinkedCursor: { message: LinkedCursorMessage },
	GotChartMessage: { metric: PodMetric, message: Chart.Message },
	ClickedReload: {},
	CompletedReloadSpin: { version: Schema.Number },
	ClickedResetTimeRange: {},
	PickedTimeRange: { patch: TimeSearchPatch },
	RejectedTimeRange: { maxRangeSeconds: Schema.Number },
})
const Msg = PodDetailMessage

const PodDetailModel = Schema.Struct({
	charts: Schema.Record(Schema.String, Chart.Model),
	isInstallOpen: Schema.Boolean,
	...FrameFields,
})

export const CompletePodReloadSpin = reloadSpin("infra-pod/CompleteReloadSpin", (version) =>
	Msg.CompletedReloadSpin({ version }),
)

const scopeOf = (props: PodDetailProps) => ({ podName: props.podName, namespace: props.search.namespace })

const seriesArgs = (
	props: PodDetailProps,
	window: AsyncResult.AsyncResult<
		{ readonly window: Readonly<{ startTime: string; endTime: string }> },
		unknown
	>,
	metric: PodMetric,
) =>
	AsyncResult.isSuccess(window)
		? {
				orgId: props.context.orgId,
				...scopeOf(props),
				metric,
				...window.value.window,
				bucketSeconds: bucketSecondsForRange(
					window.value.window.startTime,
					window.value.window.endTime,
				),
			}
		: undefined

const PodDetailDef = Html.component({
	name: "PodDetailPage",
	props: PodDetailProps,
	model: PodDetailModel,
	message: PodDetailMessage,
	queries: {
		window: {
			query: ResolveInfraWindow,
			args: ({ props, model }) =>
				windowArgs(props.search, DEFAULT_PRESET, props.context.timeZone, model.refreshVersion),
		},
		summary: {
			query: ReadPodSummary,
			args: ({ props, queries }) =>
				AsyncResult.isSuccess(queries.window)
					? { orgId: props.context.orgId, ...scopeOf(props), ...queries.window.value.window }
					: undefined,
		},
		/** This pod's restarts: the Restarts tile and the per-container table share it. */
		restarts: {
			query: ReadPodRestarts,
			args: ({ props, queries }) =>
				AsyncResult.isSuccess(queries.window)
					? {
							orgId: props.context.orgId,
							podNames: [props.podName],
							namespace: props.search.namespace,
							...queries.window.value.window,
						}
					: undefined,
		},
		cpu_limit: {
			query: ReadPodSeries,
			args: ({ props, queries }) => seriesArgs(props, queries.window, "cpu_limit"),
		},
		memory_limit: {
			query: ReadPodSeries,
			args: ({ props, queries }) => seriesArgs(props, queries.window, "memory_limit"),
		},
		cpu_usage: {
			query: ReadPodSeries,
			args: ({ props, queries }) => seriesArgs(props, queries.window, "cpu_usage"),
		},
		cpu_request: {
			query: ReadPodSeries,
			args: ({ props, queries }) => seriesArgs(props, queries.window, "cpu_request"),
		},
		memory_request: {
			query: ReadPodSeries,
			args: ({ props, queries }) => seriesArgs(props, queries.window, "memory_request"),
		},
		chartRuntime: { query: LoadChartRuntime, args: () => ({}) },
		themeColors: { query: ReadThemeColors, args: () => ({ tokens: INFRA_CHART_TOKENS }) },
	},
})

const navigate = (podName: string, search: PodDetailProps["search"]) =>
	Navigate.make({ url: hrefOf(AppRoute.InfraKubernetesPod({ podName, search })), isReplace: false })

const INIT_CHART = Chart.init()

export const PodDetailPageNoDeps = PodDetailDef.make({
	init: ($) => $.set({ charts: {}, isInstallOpen: false, ...initFrame() }),
	update: {
		ClickedRetrySummary: ($) => $.run(RetryPodSummary.make({})),
		ClickedOpenInstall: ($) => $.evolve({ isInstallOpen: true }),
		ClosedInstall: ($) => $.evolve({ isInstallOpen: false }),
		GotLinkedCursor: ($, { message }) =>
			LinkedCursorMessage.match(message, {
				CompletedMountLinkedCursor: () => $.model,
				SelectedChartRange: (range) =>
					$.run(navigate($.props.podName, { ...$.props.search, ...zoomSearchPatch(range) })),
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
				.run(CompletePodReloadSpin.make({ version: refreshVersion }))
		},
		CompletedReloadSpin: ($, { version }) =>
			version === $.model.refreshVersion ? $.evolve({ isReloading: false }) : $.model,
		ClickedResetTimeRange: ($) =>
			$.run(navigate($.props.podName, resetSearch($.props.search, DEFAULT_PRESET))),
		PickedTimeRange: ($, { patch }) =>
			$.run(navigate($.props.podName, pickedSearch($.props.search, patch))),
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
		reportBreadcrumbs(kubernetesBreadcrumbs("pods", $.props.search, [{ label: $.props.podName }])),
		reportSource(idSource(valueOf($.queries.summary)?.sourceId ?? "")),
	],
	view: (h, model) => {
		const props = h.props
		const search = props.search
		const timeSearch = effectiveTimeSearch(search, DEFAULT_PRESET)
		const queries = h.queries
		const summary = valueOf(queries.summary)
		const window = windowOf(queries.window)
		const namespace = search.namespace
		const workload = summary === null ? null : podWorkloadOf(summary)
		const hero = PageHeroParts(h, {
			kind: "Pod",
			title: props.podName,
			mono: true,
			description: "Pod metrics from the kubelet stats receiver; restarts from the cluster receiver.",
			meta: Arr.filter(
				[
					namespace
						? ClickableHeroChip(
								h,
								["ns ", namespace],
								hrefOf(
									AppRoute.InfraKubernetesPods({
										search: { ...timeSearch, namespaces: [namespace] },
									}),
								),
							)
						: null,
					workload !== null
						? ClickableHeroChip(
								h,
								[`${workload.shortKind} `, workload.name],
								hrefOf(
									AppRoute.InfraKubernetesWorkload({
										kind: workload.kind,
										workloadName: workload.name,
										search: namespace ? { ...timeSearch, namespace } : timeSearch,
									}),
								),
							)
						: null,
					summary?.nodeName
						? ClickableHeroChip(
								h,
								["node ", summary.nodeName],
								hrefOf(
									AppRoute.InfraKubernetesNode({
										nodeName: summary.nodeName,
										search:
											summary.clusterName !== undefined
												? { ...timeSearch, cluster: summary.clusterName }
												: timeSearch,
									}),
								),
							)
						: null,
					summary?.qosClass ? HeroChip(h, ["qos ", summary.qosClass]) : null,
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
						id: "infra-pod-time-range",
						search,
						defaultPreset: DEFAULT_PRESET,
						window,
						isReloading: model.isReloading,
						isFailed: false,
						onReset: Msg.ClickedResetTimeRange(),
						onReload: Msg.ClickedReload(),
						onPick: (patch) => Msg.PickedTimeRange({ patch }),
						onReject: (maxRangeSeconds) => Msg.RejectedTimeRange({ maxRangeSeconds }),
					}),
					rightPanel: RightPanel(h, {
						podName: props.podName,
						namespace,
						summary: queries.summary,
						timeSearch,
					}),
				},
				[
					h.div.class("space-y-6").children(
						hero.body,
						SummaryArea(h, queries.summary, queries.restarts, Msg.ClickedRetrySummary()),
						MetricsArea(h, {
							podName: props.podName,
							namespace,
							timeSearch,
							summary,
							series: {
								cpu_limit: queries.cpu_limit,
								memory_limit: queries.memory_limit,
								cpu_usage: queries.cpu_usage,
								cpu_request: queries.cpu_request,
								memory_request: queries.memory_request,
							},
							charts: model.charts,
							initChart: INIT_CHART,
							theme:
								AsyncResult.isSuccess(queries.themeColors) && isChartReady
									? queries.themeColors.value
									: null,
							runtime: isChartReady ? ChartRuntime.Ready() : ChartRuntime.Loading(),
							timeZone: props.context.timeZone,
							onOpenInstall: Msg.ClickedOpenInstall(),
							onChart: (metric, message) => Msg.GotChartMessage({ metric, message }),
							onLinkedCursor: (message) => Msg.GotLinkedCursor({ message }),
						}),
						ContainerRestarts(h, queries.restarts),
					),
					InstallModal(h, {
						key: "infra-pod-install",
						props: {
							id: "infra-pod-install",
							orgId: props.context.orgId,
							defaultTab: "kubernetes",
							open: model.isInstallOpen,
						},
						onEmit: { RequestedClose: () => Msg.ClosedInstall() },
					}),
				],
			),
		)
	},
})

export const PodDetailPage = PodDetailPageNoDeps.pipe(
	Component.provide([
		ResolveInfraWindow.layer,
		ReadPodSummary.layer,
		ReadPodRestarts.layer,
		RetryPodSummary.layer,
		ReadPodSeries.layer,
		ReadInstallIngestKey.layer,
		LoadChartRuntime.layer,
		ReadThemeColors.layer,
		RefreshInfra.layer,
		...appRequestsLayer,
	]),
)
