/** `/infra/kubernetes/nodes/$nodeName`: one node's capacity, metric strips and pods (Effect UI). */
import { Component, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { ChartRuntime } from "@maple/views/charts/chart-runtime"
import { INFRA_CHART_TOKENS } from "@maple/views/charts/infra-metric-series"
import * as Chart from "@maple/views/kit/charts/Chart"
import { LinkedCursorMessage } from "@maple/views/kit/charts/LinkedCursor"
import { Array as Arr, Option, Predicate, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { bucketSecondsForRange } from "../kit/constants"
import { zoomSearchPatch } from "../../../kit/chart-zoom"
import { kubernetesBreadcrumbs } from "../../../kit/view-tabs"
import { AppRoute, hrefOf } from "../../../route"
import { InfraKubernetesNodeSearch } from "../../../route/search"
import { idSource } from "../../../root/shell/source-link"
import { appRequestsLayer, CloseRailSheet, Navigate } from "../../../app-requests"
import { reportBreadcrumbs, reportRails, reportSource } from "../../../chrome"
import { nativePageProps } from "../../../context"
import { DashboardPage, railSheetsOf } from "../../../kit/DashboardPage"
import { CONTEXT_RAIL } from "../../../outbox"
import { HeroChip, PageHeroParts } from "../../../kit/InfraDetailParts"
import { LoadChartRuntime, ReadThemeColors } from "../../../queries/chart-env"
import { ReadInstallIngestKey, RefreshInfra, ResolveInfraWindow } from "../../../queries/infra"
import {
	ListInfraPods,
	NodeMetric,
	ReadNodeSeries,
	ReadNodeSummary,
	RetryInfraPods,
	RetryNodeSummary,
} from "../../../queries/kubernetes"
import { ClickableHeroChip, effectiveTimeSearch } from "../kit/DetailPivots"
import { InstallModal } from "../kit/InstallModal"
import {
	FrameControls,
	FrameFields,
	frameHandlers,
	FrameMessageFields,
	initFrame,
	reloadSpin,
	windowArgs,
	windowOf,
} from "../kit/Frame"
import { valueOf } from "../kit/results"
import { MetricsArea, PodsOnNode, RightPanel, SummaryArea } from "./view"

export const DEFAULT_PRESET = "1h"

export const NodeDetailProps = nativePageProps({ nodeName: Schema.String, search: InfraKubernetesNodeSearch })
export type NodeDetailProps = typeof NodeDetailProps.Type

export const NodeDetailMessage = UiSchema.TaggedEnum({
	ClosedRailSheet: {},
	ClickedRetrySummary: {},
	ClickedRetryPods: {},
	ClickedOpenInstall: {},
	ClosedInstall: {},
	GotLinkedCursor: { message: LinkedCursorMessage },
	GotChartMessage: { metric: NodeMetric, message: Chart.Message },
	...FrameMessageFields,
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
			dropPrevious: true,
			args: ({ props, queries }) => {
				const cluster = resolvedClusterOf(props, queries.summary)
				return AsyncResult.isSuccess(queries.window) && Option.isSome(cluster)
					? {
							orgId: props.context.orgId,
							nodeNames: [props.nodeName],
							lifecycle: "all" as const,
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
			dropPrevious: true,
			args: ({ props, queries }) =>
				seriesArgs(props, queries.window, queries.summary, "cpu_utilization"),
		},
		memory_utilization: {
			query: ReadNodeSeries,
			dropPrevious: true,
			args: ({ props, queries }) =>
				seriesArgs(props, queries.window, queries.summary, "memory_utilization"),
		},
		cpu_usage: {
			query: ReadNodeSeries,
			dropPrevious: true,
			args: ({ props, queries }) => seriesArgs(props, queries.window, queries.summary, "cpu_usage"),
		},
		memory_usage: {
			query: ReadNodeSeries,
			dropPrevious: true,
			args: ({ props, queries }) => seriesArgs(props, queries.window, queries.summary, "memory_usage"),
		},
		uptime: {
			query: ReadNodeSeries,
			dropPrevious: true,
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
		ClosedRailSheet: ($) => $.run(CloseRailSheet.make({})),
		ClickedRetrySummary: ($) => $.run(RetryNodeSummary.make({})),
		ClickedRetryPods: ($) => $.run(RetryInfraPods.make({})),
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
		...frameHandlers({
			props: NodeDetailProps,
			message: Msg,
			defaultPreset: DEFAULT_PRESET,
			navigate: (search, props) => navigate(props.nodeName, search),
			reload: () => [RefreshInfra.make({})],
			completeSpin: (version) => CompleteNodeReloadSpin.make({ version }),
		}),
	},
	subscriptions: ($) => [
		reportBreadcrumbs(kubernetesBreadcrumbs("nodes", $.props.search, [{ label: $.props.nodeName }])),
		reportRails(CONTEXT_RAIL),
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
						timeZone: props.context.timeZone,
						isReloading: model.isReloading,
						isFailed: false,
						messages: Msg,
					}),
					rails: railSheetsOf(h.props, Msg.ClosedRailSheet()),
					rightPanel: RightPanel(h, {
						nodeName: props.nodeName,
						cluster,
						summary: queries.summary,
						timeSearch,
					}),
					gap: "md",
				},
				[
					SummaryArea(h, queries.summary, Msg.ClickedRetrySummary()),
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
						onRetry: Msg.ClickedReload(),
					}),
					PodsOnNode(
						h,
						{
							timeSearch,
							referenceTime: window?.window.endTime ?? "",
							nowMs: window?.nowMs ?? 0,
							timeZone: props.context.timeZone,
							onRetry: Msg.ClickedRetryPods(),
						},
						queries.pods,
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
		RetryNodeSummary.layer,
		RetryInfraPods.layer,
		ReadInstallIngestKey.layer,
		LoadChartRuntime.layer,
		ReadThemeColors.layer,
		RefreshInfra.layer,
		...appRequestsLayer,
	]),
)
