// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** `/infra/kubernetes/workloads/$kind/$workloadName`: one workload's pods aggregated (Effect UI). */
import { Component, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { countLabel } from "@maple/ui/lib/format"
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
import { InfraKubernetesWorkloadSearch } from "../../../route/search"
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
	ListInfraPods,
	ReadWorkloadSeries,
	ReadWorkloadSummary,
	RetryInfraPods,
	RetryWorkloadSummary,
	WorkloadKind,
	WorkloadMetric,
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
import { ChartArea, KIND_LABEL, RightPanel, SummaryArea, WorkloadPods } from "./view"

export const DEFAULT_PRESET = "1h"

export const WorkloadDetailProps = nativePageProps({
	kind: WorkloadKind,
	workloadName: Schema.String,
	search: InfraKubernetesWorkloadSearch,
})
export type WorkloadDetailProps = typeof WorkloadDetailProps.Type

export const WorkloadDetailMessage = UiSchema.TaggedEnum({
	ToggledGroupByPod: { isChecked: Schema.Boolean },
	ClickedRetrySummary: {},
	ClickedRetryPods: {},
	ClickedOpenInstall: {},
	ClosedInstall: {},
	GotLinkedCursor: { message: LinkedCursorMessage },
	GotChartMessage: { metric: WorkloadMetric, message: Chart.Message },
	ClickedReload: {},
	CompletedReloadSpin: { version: Schema.Number },
	ClickedResetTimeRange: {},
	PickedTimeRange: { patch: TimeSearchPatch },
	RejectedTimeRange: { maxRangeSeconds: Schema.Number },
})
const Msg = WorkloadDetailMessage

const WorkloadDetailModel = Schema.Struct({
	/** The "Per-pod breakdown" switch, on at first. */
	groupByPod: Schema.Boolean,
	charts: Schema.Record(Schema.String, Chart.Model),
	isInstallOpen: Schema.Boolean,
	...FrameFields,
})

export const CompleteWorkloadReloadSpin = reloadSpin("infra-workload/CompleteReloadSpin", (version) =>
	Msg.CompletedReloadSpin({ version }),
)

/** The pods of this workload: `listPods` by workload, limit 200. */
const WORKLOAD_PODS_LIMIT = 200

const scopeOf = (props: WorkloadDetailProps) => ({
	kind: props.kind,
	workloadName: props.workloadName,
	namespace: props.search.namespace,
})

const seriesArgs = (
	props: WorkloadDetailProps,
	groupByPod: boolean,
	window: AsyncResult.AsyncResult<
		{ readonly window: Readonly<{ startTime: string; endTime: string }> },
		unknown
	>,
	metric: WorkloadMetric,
) =>
	AsyncResult.isSuccess(window)
		? {
				orgId: props.context.orgId,
				...scopeOf(props),
				metric,
				groupByPod,
				...window.value.window,
				bucketSeconds: bucketSecondsForRange(
					window.value.window.startTime,
					window.value.window.endTime,
				),
			}
		: undefined

const WorkloadDetailDef = Html.component({
	name: "WorkloadDetailPage",
	props: WorkloadDetailProps,
	model: WorkloadDetailModel,
	message: WorkloadDetailMessage,
	queries: {
		window: {
			query: ResolveInfraWindow,
			args: ({ props, model }) =>
				windowArgs(props.search, DEFAULT_PRESET, props.context.timeZone, model.refreshVersion),
		},
		summary: {
			query: ReadWorkloadSummary,
			args: ({ props, queries }) =>
				AsyncResult.isSuccess(queries.window)
					? { orgId: props.context.orgId, ...scopeOf(props), ...queries.window.value.window }
					: undefined,
		},
		pods: {
			query: ListInfraPods,
			args: ({ props, queries }) => {
				if (!AsyncResult.isSuccess(queries.window)) return undefined
				const namespace = props.search.namespace
				return {
					orgId: props.context.orgId,
					workloadKind: props.kind,
					workloadName: props.workloadName,
					namespaces: namespace ? [namespace] : undefined,
					...queries.window.value.window,
					limit: WORKLOAD_PODS_LIMIT,
				}
			},
		},
		cpu_limit: {
			query: ReadWorkloadSeries,
			args: ({ props, model, queries }) =>
				seriesArgs(props, model.groupByPod, queries.window, "cpu_limit"),
		},
		memory_limit: {
			query: ReadWorkloadSeries,
			args: ({ props, model, queries }) =>
				seriesArgs(props, model.groupByPod, queries.window, "memory_limit"),
		},
		cpu_usage: {
			query: ReadWorkloadSeries,
			args: ({ props, model, queries }) =>
				seriesArgs(props, model.groupByPod, queries.window, "cpu_usage"),
		},
		chartRuntime: { query: LoadChartRuntime, args: () => ({}) },
		themeColors: { query: ReadThemeColors, args: () => ({ tokens: INFRA_CHART_TOKENS }) },
	},
})

const navigate = (props: WorkloadDetailProps, search: WorkloadDetailProps["search"]) =>
	Navigate.make({
		url: hrefOf(
			AppRoute.InfraKubernetesWorkload({ kind: props.kind, workloadName: props.workloadName, search }),
		),
		isReplace: false,
	})

const INIT_CHART = Chart.init()

export const WorkloadDetailPageNoDeps = WorkloadDetailDef.make({
	init: ($) => $.set({ groupByPod: true, charts: {}, isInstallOpen: false, ...initFrame() }),
	update: {
		ToggledGroupByPod: ($, { isChecked }) => $.evolve({ groupByPod: isChecked }),
		ClickedRetrySummary: ($) => $.run(RetryWorkloadSummary.make({})),
		ClickedRetryPods: ($) => $.run(RetryInfraPods.make({})),
		ClickedOpenInstall: ($) => $.evolve({ isInstallOpen: true }),
		ClosedInstall: ($) => $.evolve({ isInstallOpen: false }),
		GotLinkedCursor: ($, { message }) =>
			LinkedCursorMessage.match(message, {
				CompletedMountLinkedCursor: () => $.model,
				SelectedChartRange: (range) =>
					$.run(navigate($.props, { ...$.props.search, ...zoomSearchPatch(range) })),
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
				.run(CompleteWorkloadReloadSpin.make({ version: refreshVersion }))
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
	},
	subscriptions: ($) => [
		reportBreadcrumbs(
			kubernetesBreadcrumbs("workloads", $.props.search, [{ label: $.props.workloadName }]),
		),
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
		const kindLabel = KIND_LABEL.get(props.kind) ?? props.kind
		const hero = PageHeroParts(h, {
			kind: kindLabel,
			title: props.workloadName,
			mono: true,
			description: `${kindLabel}${namespace ? ` in namespace ${namespace}` : ""}, aggregated from pod metrics.`,
			meta: Arr.filter(
				[
					namespace
						? ClickableHeroChip(
								h,
								["ns ", namespace],
								hrefOf(
									AppRoute.InfraKubernetesWorkloads({
										search: { ...timeSearch, namespaces: [namespace] },
									}),
								),
							)
						: null,
					summary === null ? null : HeroChip(h, [countLabel(summary.podCount, "pod")]),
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
						id: "infra-workload-time-range",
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
						kind: props.kind,
						workloadName: props.workloadName,
						namespace,
						summary: queries.summary,
						timeSearch,
					}),
				},
				[
					h.div.class("space-y-6").children(
						hero.body,
						SummaryArea(h, queries.summary, Msg.ClickedRetrySummary()),
						ChartArea(h, {
							kind: props.kind,
							workloadName: props.workloadName,
							namespace,
							timeSearch,
							summary,
							groupByPod: model.groupByPod,
							series: {
								cpu_limit: queries.cpu_limit,
								memory_limit: queries.memory_limit,
								cpu_usage: queries.cpu_usage,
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
							onGroupByPod: (isChecked) => Msg.ToggledGroupByPod({ isChecked }),
							onChart: (metric, message) => Msg.GotChartMessage({ metric, message }),
							onLinkedCursor: (message) => Msg.GotLinkedCursor({ message }),
						}),
						WorkloadPods(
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
					),
					InstallModal(h, {
						key: "infra-workload-install",
						props: {
							id: "infra-workload-install",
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

export const WorkloadDetailPage = WorkloadDetailPageNoDeps.pipe(
	Component.provide([
		ResolveInfraWindow.layer,
		ReadWorkloadSummary.layer,
		ListInfraPods.layer,
		ReadWorkloadSeries.layer,
		ReadInstallIngestKey.layer,
		LoadChartRuntime.layer,
		ReadThemeColors.layer,
		RefreshInfra.layer,
		RetryWorkloadSummary.layer,
		RetryInfraPods.layer,
		...appRequestsLayer,
	]),
)
