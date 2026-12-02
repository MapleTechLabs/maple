// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** `/infra/kubernetes/pods/$podName`: one pod's limits, metric charts and restarts (Effect UI). */
import { Component, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { ChartRuntime } from "@maple/views/charts/chart-runtime"
import { INFRA_CHART_TOKENS } from "@maple/views/charts/infra-metric-series"
import * as Chart from "@maple/views/kit/charts/Chart"
import { Array as Arr, Predicate, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { bucketSecondsForRange } from "../../../../page/infra/kit/constants"
import { kubernetesBreadcrumbs } from "../../../../page/kit/view-tabs"
import { AppRoute, hrefOf } from "../../../../route"
import { InfraKubernetesPodSearch } from "../../../../route/search"
import { idSource } from "../../../../shell/source-link"
import { appRequestsLayer, Navigate, ShowToast } from "../../../app-requests"
import { reportBreadcrumbs, reportSource } from "../../../chrome"
import { nativePageProps } from "../../../context"
import { DashboardPage } from "../../../kit/DashboardPage"
import { HeroChip, PageHeroParts } from "../../../kit/InfraDetailParts"
import { rejectedRangeTitle, TimeSearchPatch } from "../../../kit/TimeRangePicker"
import { LoadChartRuntime, ReadThemeColors } from "../../../queries/chart-env"
import { RefreshInfra, ResolveInfraWindow } from "../../../queries/infra"
import {
	PodMetric,
	ReadPodRestarts,
	ReadPodSeries,
	ReadPodSummary,
	RetryPodSummary,
} from "../../../queries/kubernetes"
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
import { ContainerRestarts, MetricArea, RightPanel, SummaryArea } from "./view"

export const DEFAULT_PRESET = "1h"

export const PodDetailProps = nativePageProps({ podName: Schema.String, search: InfraKubernetesPodSearch })
export type PodDetailProps = typeof PodDetailProps.Type

export const PodDetailMessage = UiSchema.TaggedEnum({
	ClickedMetric: { metric: PodMetric },
	ClickedRetrySummary: {},
	GotChartMessage: { metric: PodMetric, message: Chart.Message },
	ClickedReload: {},
	CompletedReloadSpin: { version: Schema.Number },
	ClickedResetTimeRange: {},
	PickedTimeRange: { patch: TimeSearchPatch },
	RejectedTimeRange: { maxRangeSeconds: Schema.Number },
})
const Msg = PodDetailMessage

const PodDetailModel = Schema.Struct({
	metric: PodMetric,
	charts: Schema.Record(Schema.String, Chart.Model),
	...FrameFields,
})

export const CompletePodReloadSpin = reloadSpin("infra-pod/CompleteReloadSpin", (version) =>
	Msg.CompletedReloadSpin({ version }),
)

const scopeOf = (props: PodDetailProps) => ({ podName: props.podName, namespace: props.search.namespace })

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
		// The selected metric only; another tab loads when picked.
		series: {
			query: ReadPodSeries,
			args: ({ props, model, queries }) => {
				if (!AsyncResult.isSuccess(queries.window)) return undefined
				const window = queries.window.value.window
				return {
					orgId: props.context.orgId,
					...scopeOf(props),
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

const navigate = (podName: string, search: PodDetailProps["search"]) =>
	Navigate.make({ url: hrefOf(AppRoute.InfraKubernetesPod({ podName, search })), isReplace: false })

export const PodDetailPageNoDeps = PodDetailDef.make({
	init: ($) => $.set({ metric: "cpu_usage", charts: {}, ...initFrame() }),
	update: {
		ClickedMetric: ($, { metric }) => (metric === $.model.metric ? $.model : $.evolve({ metric })),
		ClickedRetrySummary: ($) => $.run(RetryPodSummary.make({})),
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
		const queries = h.queries
		const summary = valueOf(queries.summary)
		const window = windowOf(queries.window)
		const namespace = search.namespace
		const hero = PageHeroParts(h, {
			kind: "Pod",
			title: props.podName,
			mono: true,
			description: "Pod metrics from the kubelet stats receiver; restarts from the cluster receiver.",
			meta: Arr.filter(
				[
					namespace ? HeroChip(h, ["ns ", namespace]) : null,
					summary?.nodeName ? HeroChip(h, ["node ", summary.nodeName]) : null,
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
					rightPanel: RightPanel(h, queries.summary),
				},
				[
					h.div.class("space-y-6").children(
						hero.body,
						SummaryArea(h, queries.summary, queries.restarts, Msg.ClickedRetrySummary()),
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
						ContainerRestarts(h, queries.restarts),
					),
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
		LoadChartRuntime.layer,
		ReadThemeColors.layer,
		RefreshInfra.layer,
		...appRequestsLayer,
	]),
)
