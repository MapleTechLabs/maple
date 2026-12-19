// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** `/infra/kubernetes/nodes/$nodeName`: one node's capacity, metric strips and pods (Effect UI). */
import { Component, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { ChartRuntime } from "@maple/views/charts/chart-runtime"
import { INFRA_CHART_TOKENS } from "@maple/views/charts/infra-metric-series"
import * as Chart from "@maple/views/kit/charts/Chart"
import { LinkedCursorMessage } from "@maple/views/kit/charts/LinkedCursor"
import { Number as Num, Array as Arr, Option, Predicate, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { bucketSecondsForRange } from "../kit/constants"
import { zoomSearchPatch } from "../../../kit/chart-zoom"
import { kubernetesBreadcrumbs } from "../../../kit/view-tabs"
import { AppRoute, hrefOf } from "../../../route"
import { InfraKubernetesNodeSearch } from "../../../route/search"
import { idSource } from "../../../root/shell/source-link"
import { appRequestsLayer, Navigate, ShowToast } from "../../../app-requests"
import { reportBreadcrumbs, reportSource } from "../../../chrome"
import { nativePageProps } from "../../../context"
import { DashboardPage } from "../../../kit/DashboardPage"
import { HeroChip, PageHeroParts } from "../../../kit/InfraDetailParts"
import { rejectedRangeTitle, TimeSearchPatch } from "../../../kit/TimeRangePicker"
import { LoadChartRuntime, ReadThemeColors } from "../../../queries/chart-env"
import { ReadInstallIngestKey, RefreshInfra, ResolveInfraWindow } from "../../../queries/infra"
import { ListInfraPods, NodeMetric, ReadNodeSeries, ReadNodeSummary } from "../../../queries/kubernetes"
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
import { MetricsArea, PodsOnNode, RightPanel, SummaryArea } from "./view"

export const DEFAULT_PRESET = "1h"

export const NodeDetailProps = nativePageProps({ nodeName: Schema.String, search: InfraKubernetesNodeSearch })
export type NodeDetailProps = typeof NodeDetailProps.Type

export const NodeDetailMessage = UiSchema.TaggedEnum({
	ClickedOpenInstall: {},
	ClosedInstall: {},
	GotLinkedCursor: { message: LinkedCursorMessage },
	GotChartMessage: { metric: NodeMetric, message: Chart.Message },
	ClickedReload: {},
	CompletedReloadSpin: { version: Schema.Number },
	ClickedResetTimeRange: {},
	PickedTimeRange: { patch: TimeSearchPatch },
	RejectedTimeRange: { maxRangeSeconds: Schema.Number },
})
const Msg = NodeDetailMessage

const NodeDetailModel = Schema.Struct({
	charts: Schema.Record(Schema.String, Chart.Model),
	isInstallOpen: Schema.Boolean,
	...FrameFields,
})

export const CompleteNodeReloadSpin = reloadSpin("infra-node/CompleteReloadSpin", (version) =>
	Msg.CompletedReloadSpin({ version }),
)

/** The pods on this node: `listPods` with `nodeNames: [nodeName]` (+ `clusters` when scoped), limit 200. */
const NODE_PODS_LIMIT = 200

const scopeOf = (props: NodeDetailProps) => ({
	nodeName: props.nodeName,
	clusterName: props.search.cluster,
})

const resolvedClusterOf = (
	props: NodeDetailProps,
	summary: AsyncResult.AsyncResult<{ readonly clusterName?: string | undefined } | null, unknown>,
): Option.Option<string | undefined> =>
	props.search.cluster !== undefined
		? Option.some(props.search.cluster)
		: AsyncResult.isInitial(summary)
			? Option.none()
			: Option.some(AsyncResult.isSuccess(summary) ? summary.value?.clusterName : undefined)

const seriesArgs = (
	props: NodeDetailProps,
	window: AsyncResult.AsyncResult<
		{ readonly window: Readonly<{ startTime: string; endTime: string }> },
		unknown
	>,
	summary: AsyncResult.AsyncResult<{ readonly clusterName?: string | undefined } | null, unknown>,
	metric: NodeMetric,
) => {
	const cluster = resolvedClusterOf(props, summary)
	return AsyncResult.isSuccess(window) && Option.isSome(cluster)
		? {
				orgId: props.context.orgId,
				nodeName: props.nodeName,
				clusterName: cluster.value,
				metric,
				...window.value.window,
				bucketSeconds: bucketSecondsForRange(
					window.value.window.startTime,
					window.value.window.endTime,
				),
			}
		: undefined
}

const NodeDetailDef = Html.component({
	name: "NodeDetailPage",
	props: NodeDetailProps,
	model: NodeDetailModel,
	message: NodeDetailMessage,
	queries: {
		window: {
			query: ResolveInfraWindow,
			args: ({ props, model }) =>
				windowArgs(props.search, DEFAULT_PRESET, props.context.timeZone, model.refreshVersion),
		},
		summary: {
			query: ReadNodeSummary,
			dropPrevious: true,
			args: ({ props, queries }) =>
				AsyncResult.isSuccess(queries.window)
					? { orgId: props.context.orgId, ...scopeOf(props), ...queries.window.value.window }
					: undefined,
		},
		pods: {
			query: ListInfraPods,
			args: ({ props, queries }) => {
				const cluster = resolvedClusterOf(props, queries.summary)
				return AsyncResult.isSuccess(queries.window) && Option.isSome(cluster)
					? {
							orgId: props.context.orgId,
							nodeNames: [props.nodeName],
							...Option.match(Option.fromUndefinedOr(cluster.value), {
								onNone: () => undefined,
								onSome: (resolved) => ({ clusters: [resolved] }),
							}),
							...queries.window.value.window,
							limit: NODE_PODS_LIMIT,
						}
					: undefined
			},
		},
		cpu_utilization: {
			query: ReadNodeSeries,
			args: ({ props, queries }) =>
				seriesArgs(props, queries.window, queries.summary, "cpu_utilization"),
		},
		memory_utilization: {
			query: ReadNodeSeries,
			args: ({ props, queries }) =>
				seriesArgs(props, queries.window, queries.summary, "memory_utilization"),
		},
		cpu_usage: {
			query: ReadNodeSeries,
			args: ({ props, queries }) => seriesArgs(props, queries.window, queries.summary, "cpu_usage"),
		},
		memory_usage: {
			query: ReadNodeSeries,
			args: ({ props, queries }) => seriesArgs(props, queries.window, queries.summary, "memory_usage"),
		},
		uptime: {
			query: ReadNodeSeries,
			args: ({ props, queries }) => seriesArgs(props, queries.window, queries.summary, "uptime"),
		},
		chartRuntime: { query: LoadChartRuntime, args: () => ({}) },
		themeColors: { query: ReadThemeColors, args: () => ({ tokens: INFRA_CHART_TOKENS }) },
	},
})

const navigate = (nodeName: string, search: NodeDetailProps["search"]) =>
	Navigate.make({ url: hrefOf(AppRoute.InfraKubernetesNode({ nodeName, search })), isReplace: false })

const INIT_CHART = Chart.init()

export const NodeDetailPageNoDeps = NodeDetailDef.make({
	init: ($) => $.set({ charts: {}, isInstallOpen: false, ...initFrame() }),
	update: {
		ClickedOpenInstall: ($) => $.evolve({ isInstallOpen: true }),
		ClosedInstall: ($) => $.evolve({ isInstallOpen: false }),
		GotLinkedCursor: ($, { message }) =>
			LinkedCursorMessage.match(message, {
				CompletedMountLinkedCursor: () => $.model,
				SelectedChartRange: (range) =>
					$.run(navigate($.props.nodeName, { ...$.props.search, ...zoomSearchPatch(range) })),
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
				.run(CompleteNodeReloadSpin.make({ version: refreshVersion }))
		},
		CompletedReloadSpin: ($, { version }) =>
			version === $.model.refreshVersion ? $.evolve({ isReloading: false }) : $.model,
		ClickedResetTimeRange: ($) =>
			$.run(navigate($.props.nodeName, resetSearch($.props.search, DEFAULT_PRESET))),
		PickedTimeRange: ($, { patch }) =>
			$.run(navigate($.props.nodeName, pickedSearch($.props.search, patch))),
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
		reportBreadcrumbs(kubernetesBreadcrumbs("nodes", $.props.search, [{ label: $.props.nodeName }])),
		reportSource(idSource(valueOf($.queries.summary)?.sourceId ?? "")),
	],
	view: (h, model) => {
		const props = h.props
		const search = props.search
		const timeSearch = effectiveTimeSearch(search, DEFAULT_PRESET)
		const queries = h.queries
		const summary = valueOf(queries.summary)
		const window = windowOf(queries.window)
		const cluster = search.cluster ?? summary?.clusterName
		const hero = PageHeroParts(h, {
			kind: "Node",
			title: props.nodeName,
			mono: true,
			description:
				"Usage from the kubelet stats receiver, allocatable capacity from the cluster receiver.",
			meta: Arr.filter(
				[
					cluster
						? ClickableHeroChip(
								h,
								["cluster ", cluster],
								hrefOf(
									AppRoute.InfraKubernetesNodes({
										search: { ...timeSearch, clusters: [cluster] },
									}),
								),
							)
						: null,
					summary?.kubeletVersion ? HeroChip(h, ["kubelet ", summary.kubeletVersion]) : null,
					summary?.containerRuntime ? HeroChip(h, ["runtime ", summary.containerRuntime]) : null,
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
						id: "infra-node-time-range",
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
						nodeName: props.nodeName,
						cluster,
						summary: queries.summary,
						timeSearch,
					}),
				},
				[
					h.div.class("space-y-6").children(
						hero.body,
						SummaryArea(h, queries.summary),
						MetricsArea(h, {
							nodeName: props.nodeName,
							cluster,
							timeSearch,
							summary,
							series: {
								cpu_utilization: queries.cpu_utilization,
								memory_utilization: queries.memory_utilization,
								cpu_usage: queries.cpu_usage,
								memory_usage: queries.memory_usage,
								uptime: queries.uptime,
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
						PodsOnNode(
							h,
							{
								timeSearch,
								referenceTime: window?.window.endTime ?? "",
								nowMs: window?.nowMs ?? 0,
								timeZone: props.context.timeZone,
							},
							queries.pods,
						),
					),
					InstallModal(h, {
						key: "infra-node-install",
						props: {
							id: "infra-node-install",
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

export const NodeDetailPage = NodeDetailPageNoDeps.pipe(
	Component.provide([
		ResolveInfraWindow.layer,
		ReadNodeSummary.layer,
		ListInfraPods.layer,
		ReadNodeSeries.layer,
		ReadInstallIngestKey.layer,
		LoadChartRuntime.layer,
		ReadThemeColors.layer,
		RefreshInfra.layer,
		...appRequestsLayer,
	]),
)
