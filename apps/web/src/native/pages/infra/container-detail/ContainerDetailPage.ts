// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** `/infra/containers/$containerName`: one container's stats and metric charts (Effect UI). */
import { Component, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { ChartRuntime } from "@maple/views/charts/chart-runtime"
import { INFRA_CHART_TOKENS } from "@maple/views/charts/infra-metric-series"
import * as Chart from "@maple/views/kit/charts/Chart"
import { Array as Arr, Predicate, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { bucketSecondsForRange } from "../../../../page/infra/kit/constants"
import { WIDEN_TIME_PRESET } from "../../../../page/kit/time-controls"
import { AppRoute, hrefOf } from "../../../../route"
import { InfraContainerSearch } from "../../../../route/search"
import { idSource } from "../../../../shell/source-link"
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
	RefreshInfra,
	ResolveInfraWindow,
	RetryContainerSummary,
} from "../../../queries/infra"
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
import { MetricArea, RightPanel, SummaryArea } from "./view"

export const DEFAULT_PRESET = "1h"

export const ContainerDetailProps = nativePageProps({
	containerName: Schema.String,
	search: InfraContainerSearch,
})
export type ContainerDetailProps = typeof ContainerDetailProps.Type

export const ContainerDetailMessage = UiSchema.TaggedEnum({
	ClickedMetric: { metric: ContainerMetric },
	ClickedRetrySummary: {},
	ClickedWidenRange: {},
	GotChartMessage: { metric: ContainerMetric, message: Chart.Message },
	ClickedReload: {},
	CompletedReloadSpin: { version: Schema.Number },
	ClickedResetTimeRange: {},
	PickedTimeRange: { patch: TimeSearchPatch },
	RejectedTimeRange: { maxRangeSeconds: Schema.Number },
})
export type ContainerDetailMessage = typeof ContainerDetailMessage.Type

const ContainerDetailModel = Schema.Struct({
	metric: ContainerMetric,
	charts: Schema.Record(Schema.String, Chart.Model),
	...FrameFields,
})

export const CompleteContainerReloadSpin = reloadSpin("infra-container/CompleteReloadSpin", (version) =>
	ContainerDetailMessage.CompletedReloadSpin({ version }),
)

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
		// The selected metric only; another tab loads when picked.
		series: {
			query: ReadContainerSeries,
			args: ({ props, model, queries }) => {
				if (!AsyncResult.isSuccess(queries.window)) return undefined
				const window = queries.window.value.window
				return {
					orgId: props.context.orgId,
					containerName: props.containerName,
					hostName: props.search.host,
					metric: model.metric,
					...window,
					bucketSeconds: bucketSecondsForRange(window.startTime, window.endTime),
				}
			},
		},
		// The charts paint once the chart library loaded and the theme's colours are read.
		chartRuntime: { query: LoadChartRuntime, args: () => ({}) },
		themeColors: { query: ReadThemeColors, args: () => ({ tokens: INFRA_CHART_TOKENS }) },
	},
})

export type H = Html.H<ContainerDetailMessage>

/** Infrastructure, Containers, then this container. */
export const breadcrumbsOf = (containerName: string) => [
	{ label: "Infrastructure", href: "/infra" },
	{ label: "Containers", href: "/infra/containers" },
	{ label: containerName },
]

const navigate = (containerName: string, search: ContainerDetailProps["search"]) =>
	Navigate.make({ url: hrefOf(AppRoute.InfraContainer({ containerName, search })), isReplace: false })

export const ContainerDetailPageNoDeps = ContainerDetailDef.make({
	init: ($) => $.set({ metric: "cpu", charts: {}, ...initFrame() }),
	update: {
		ClickedMetric: ($, { metric }) => (metric === $.model.metric ? $.model : $.evolve({ metric })),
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
		reportBreadcrumbs(breadcrumbsOf($.props.containerName)),
		reportSource(idSource(valueOf($.queries.summary)?.sourceId ?? "")),
	],
	view: (h, model) => {
		const props = h.props
		const search = props.search
		const queries = h.queries
		const summary = valueOf(queries.summary)
		const hero = PageHeroParts(h, {
			kind: "Container",
			title: props.containerName,
			mono: true,
			description: "Container metrics from the Docker stats receiver.",
			meta: Arr.filter(
				[
					summary?.hostName ? HeroChip(h, ["host ", summary.hostName]) : null,
					summary?.imageName ? HeroChip(h, ["image ", summary.imageName]) : null,
					summary?.runtime ? HeroChip(h, ["runtime ", summary.runtime]) : null,
				],
				Predicate.isNotNull,
			),
		})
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
					rightPanel: RightPanel(h, queries.summary),
					gap: "md",
				},
				[
					hero.body,
					SummaryArea(h, queries.summary, search),
					MetricArea(h, {
						metric: model.metric,
						series: queries.series,
						chart: model.charts[model.metric] ?? Chart.init(),
						theme:
							AsyncResult.isSuccess(queries.themeColors) &&
							AsyncResult.isSuccess(queries.chartRuntime)
								? queries.themeColors.value
								: null,
						runtime: AsyncResult.isSuccess(queries.chartRuntime)
							? ChartRuntime.Ready()
							: ChartRuntime.Loading(),
						timeZone: props.context.timeZone,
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
		LoadChartRuntime.layer,
		ReadThemeColors.layer,
		RefreshInfra.layer,
		RetryContainerSummary.layer,
		...appRequestsLayer,
	]),
)
