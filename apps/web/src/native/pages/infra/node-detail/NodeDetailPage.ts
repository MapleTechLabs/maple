// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** `/infra/kubernetes/nodes/$nodeName`: one node's capacity, metric charts and pods (Effect UI). */
import { Component, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { ChartRuntime } from "@maple/views/charts/chart-runtime"
import { INFRA_CHART_TOKENS } from "@maple/views/charts/infra-metric-series"
import * as Chart from "@maple/views/kit/charts/Chart"
import { Array as Arr, Predicate, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { bucketSecondsForRange } from "../../../../page/infra/kit/constants"
import { kubernetesBreadcrumbs, pickTimeSearch } from "../../../../page/kit/view-tabs"
import { AppRoute, hrefOf } from "../../../../route"
import { InfraKubernetesNodeSearch } from "../../../../route/search"
import { idSource } from "../../../../shell/source-link"
import { appRequestsLayer, Navigate, ShowToast } from "../../../app-requests"
import { reportBreadcrumbs, reportSource } from "../../../chrome"
import { nativePageProps } from "../../../context"
import { DashboardPage } from "../../../kit/DashboardPage"
import { HeroChip, PageHeroParts } from "../../../kit/InfraDetailParts"
import { rejectedRangeTitle, TimeSearchPatch } from "../../../kit/TimeRangePicker"
import { LoadChartRuntime, ReadThemeColors } from "../../../queries/chart-env"
import { RefreshInfra, ResolveInfraWindow } from "../../../queries/infra"
import { ListInfraPods, NodeMetric, ReadNodeSeries, ReadNodeSummary } from "../../../queries/kubernetes"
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
import { MetricArea, PodsOnNode, RightPanel, Stats } from "./view"

export const DEFAULT_PRESET = "1h"

export const NodeDetailProps = nativePageProps({ nodeName: Schema.String, search: InfraKubernetesNodeSearch })
export type NodeDetailProps = typeof NodeDetailProps.Type

export const NodeDetailMessage = UiSchema.TaggedEnum({
	ClickedMetric: { metric: NodeMetric },
	GotChartMessage: { metric: NodeMetric, message: Chart.Message },
	ClickedReload: {},
	CompletedReloadSpin: { version: Schema.Number },
	ClickedResetTimeRange: {},
	PickedTimeRange: { patch: TimeSearchPatch },
	RejectedTimeRange: { maxRangeSeconds: Schema.Number },
})
const Msg = NodeDetailMessage

const NodeDetailModel = Schema.Struct({
	metric: NodeMetric,
	charts: Schema.Record(Schema.String, Chart.Model),
	...FrameFields,
})

export const CompleteNodeReloadSpin = reloadSpin("infra-node/CompleteReloadSpin", (version) =>
	Msg.CompletedReloadSpin({ version }),
)

/** The pods on this node: `listPods` with `nodeNames: [nodeName]`, limit 200. */
const NODE_PODS_LIMIT = 200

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
			args: ({ props, queries }) =>
				AsyncResult.isSuccess(queries.window)
					? { orgId: props.context.orgId, nodeName: props.nodeName, ...queries.window.value.window }
					: undefined,
		},
		pods: {
			query: ListInfraPods,
			args: ({ props, queries }) =>
				AsyncResult.isSuccess(queries.window)
					? {
							orgId: props.context.orgId,
							nodeNames: [props.nodeName],
							...queries.window.value.window,
							limit: NODE_PODS_LIMIT,
						}
					: undefined,
		},
		// The selected metric only; another tab loads when picked.
		series: {
			query: ReadNodeSeries,
			args: ({ props, model, queries }) => {
				if (!AsyncResult.isSuccess(queries.window)) return undefined
				const window = queries.window.value.window
				return {
					orgId: props.context.orgId,
					nodeName: props.nodeName,
					metric: model.metric,
					...window,
					bucketSeconds: bucketSecondsForRange(window.startTime, window.endTime),
				}
			},
		},
		chartRuntime: { query: LoadChartRuntime, args: () => ({}) },
		themeColors: { query: ReadThemeColors, args: () => ({ tokens: INFRA_CHART_TOKENS }) },
	},
})

const navigate = (nodeName: string, search: NodeDetailProps["search"]) =>
	Navigate.make({ url: hrefOf(AppRoute.InfraKubernetesNode({ nodeName, search })), isReplace: false })

export const NodeDetailPageNoDeps = NodeDetailDef.make({
	init: ($) => $.set({ metric: "cpu_usage", charts: {}, ...initFrame() }),
	update: {
		ClickedMetric: ($, { metric }) => (metric === $.model.metric ? $.model : $.evolve({ metric })),
		GotChartMessage: ($, { metric, message }) =>
			$.evolve({
				charts: {
					...$.model.charts,
					[metric]: Chart.update($.model.charts[metric] ?? Chart.init(), message).model,
				},
			}),
		// The window re-reads up to now; a custom range cannot move, so its reads refetch too.
		ClickedReload: ($) => {
			const refreshVersion = $.model.refreshVersion + 1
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
		const queries = h.queries
		const summary = valueOf(queries.summary)
		const window = windowOf(queries.window)
		const hero = PageHeroParts(h, {
			kind: "Node",
			title: props.nodeName,
			mono: true,
			description:
				"Usage from the kubelet stats receiver, allocatable capacity from the cluster receiver.",
			meta:
				summary === null
					? undefined
					: Arr.filter(
							[
								summary.kubeletVersion
									? HeroChip(h, ["kubelet ", summary.kubeletVersion])
									: null,
								summary.containerRuntime
									? HeroChip(h, ["runtime ", summary.containerRuntime])
									: null,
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
					rightPanel: RightPanel(h, queries.summary),
				},
				[
					h.div.class("space-y-6").children(
						hero.body,
						Stats(h, summary),
						MetricArea(h, {
							metric: model.metric,
							series: queries.series,
							chart: model.charts[model.metric] ?? Chart.init(),
							theme:
								AsyncResult.isSuccess(queries.themeColors) && isChartReady
									? queries.themeColors.value
									: null,
							runtime: isChartReady ? ChartRuntime.Ready() : ChartRuntime.Loading(),
							timeZone: props.context.timeZone,
							onMetric: (metric) => Msg.ClickedMetric({ metric }),
							onChart: (message) => Msg.GotChartMessage({ metric: model.metric, message }),
						}),
						PodsOnNode(
							h,
							{
								timeSearch: pickTimeSearch(search),
								referenceTime: window?.window.endTime ?? "",
								nowMs: window?.nowMs ?? 0,
								timeZone: props.context.timeZone,
							},
							queries.pods,
						),
					),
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
		LoadChartRuntime.layer,
		ReadThemeColors.layer,
		RefreshInfra.layer,
		...appRequestsLayer,
	]),
)
