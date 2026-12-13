// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * `/infra/kubernetes/services[/$serviceName]`: the service lens (Effect UI). One instance spans both
 * routes, so picking a service keeps the rail; the pick arrives as props.
 */
import { Component, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { INFRA_CHART_TOKENS } from "@maple/views/charts/infra-metric-series"
import * as Chart from "@maple/views/kit/charts/Chart"
import { LinkedCursorMessage } from "@maple/views/kit/charts/LinkedCursor"
import { Number as Num, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { kubernetesBreadcrumbs } from "../../../kit/view-tabs"
import { AppRoute, hrefOf } from "../../../route"
import { InfraKubernetesServiceSearch } from "../../../route/search"
import { appRequestsLayer, CloseRailSheet, Navigate, ShowToast } from "../../../app-requests"
import { reportBreadcrumbs, reportRails } from "../../../chrome"
import { nativePageProps } from "../../../context"
import { DashboardPage, railSheetsOf } from "../../../kit/DashboardPage"
import { DetailTitle } from "../../../kit/DetailHeader"
import { KubernetesViewTabs } from "../../../kit/InfraListParts"
import { rejectedRangeTitle, TimeSearchPatch } from "../../../kit/TimeRangePicker"
import { FILTER_RAIL } from "../../../outbox"
import { LoadChartRuntime, ReadThemeColors } from "../../../queries/chart-env"
import { RefreshInfra, ResolveInfraWindow } from "../../../queries/infra"
import {
	ListInfraPods,
	ListLensServiceNames,
	ListServiceWorkloads,
	ReadLensServiceOverview,
	ReadWorkloadSeries,
	RetryInfraPods,
	RetryLensOverview,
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
import { bucketSecondsOf, linkedWorkload } from "./derive"
import { LensRail, railState } from "./Rail"
import { LensBody } from "./view"
import { PickAService } from "./view-parts"

export const DEFAULT_PRESET = "12h"
/** Matches the pod table's own page size on the browse route. */
const POD_LIMIT = 50

export const ServiceLensProps = nativePageProps({
	/** `null` on `/infra/kubernetes/services`: nothing picked. */
	serviceName: Schema.NullOr(Schema.String),
	search: InfraKubernetesServiceSearch,
})
export type ServiceLensProps = typeof ServiceLensProps.Type

export const ServiceLensMessage = UiSchema.TaggedEnum({
	ClickedRetryOverview: {},
	ClickedRetryPods: {},
	GotChartMessage: { id: Schema.String, message: Chart.Message },
	GotLinkedCursor: { message: LinkedCursorMessage },
	ClickedReload: {},
	CompletedReloadSpin: { version: Schema.Number },
	ClickedResetTimeRange: {},
	PickedTimeRange: { patch: TimeSearchPatch },
	RejectedTimeRange: { maxRangeSeconds: Schema.Number },
	ClosedRailSheet: {},
})
const Msg = ServiceLensMessage

const ServiceLensModel = Schema.Struct({
	/** The strip charts' state, keyed by chart id; a new pick starts them afresh. */
	chartsOf: Schema.NullOr(Schema.String),
	charts: Schema.Record(Schema.String, Chart.Model),
	...FrameFields,
})

export const CompleteLensReloadSpin = reloadSpin("infra-lens/CompleteReloadSpin", (version) =>
	Msg.CompletedReloadSpin({ version }),
)

type Window = Readonly<{ startTime: string; endTime: string }>
const windowFrom = (result: AsyncResult.AsyncResult<{ window: Window }>): Window | undefined =>
	AsyncResult.isSuccess(result) ? result.value.window : undefined

const ServiceLensDef = Html.component({
	name: "ServiceLensPage",
	props: ServiceLensProps,
	model: ServiceLensModel,
	message: ServiceLensMessage,
	queries: {
		window: {
			query: ResolveInfraWindow,
			args: ({ props, model }) =>
				windowArgs(props.search, DEFAULT_PRESET, props.context.timeZone, model.refreshVersion),
		},
		names: {
			query: ListLensServiceNames,
			args: ({ props, queries }) => {
				const window = windowFrom(queries.window)
				if (window === undefined) return undefined
				const pinned = props.context.pinnedNamespace
				return {
					orgId: props.context.orgId,
					...window,
					namespaces: pinned === null ? undefined : [pinned],
				}
			},
		},
		workloads: {
			query: ListServiceWorkloads,
			args: ({ props, queries }) => {
				const window = windowFrom(queries.window)
				const names = valueOf(queries.names)
				return window === undefined || names === null
					? undefined
					: { orgId: props.context.orgId, ...window, services: names }
			},
		},
		linked: {
			query: ListServiceWorkloads,
			args: ({ props, queries }) => {
				const window = windowFrom(queries.window)
				return window === undefined || props.serviceName === null
					? undefined
					: { orgId: props.context.orgId, ...window, services: [props.serviceName] }
			},
		},
		overview: {
			query: ReadLensServiceOverview,
			args: ({ props, queries }) => {
				const window = windowFrom(queries.window)
				return window === undefined || props.serviceName === null
					? undefined
					: { orgId: props.context.orgId, ...window, serviceName: props.serviceName }
			},
		},
		// The unscoped page until the workload lands, then the workload's.
		pods: {
			query: ListInfraPods,
			args: ({ props, queries }) => {
				const window = windowFrom(queries.window)
				if (window === undefined || props.serviceName === null) return undefined
				const workload = linkedWorkload(valueOf(queries.linked) ?? [])
				return {
					orgId: props.context.orgId,
					...window,
					workloadKind: workload?.workloadKind,
					workloadName: workload?.workloadName || undefined,
					namespaces: workload?.namespace ? [workload.namespace] : undefined,
					limit: POD_LIMIT,
				}
			},
		},
		// CPU of limit per pod, on the service series' bucket width; nothing without a workload.
		cpu: {
			query: ReadWorkloadSeries,
			args: ({ props, queries }) => {
				const window = windowFrom(queries.window)
				const workload = linkedWorkload(valueOf(queries.linked) ?? [])
				if (window === undefined || props.serviceName === null || workload === null) return undefined
				return {
					orgId: props.context.orgId,
					kind: workload.workloadKind,
					workloadName: workload.workloadName,
					namespace: workload.namespace || undefined,
					metric: "cpu_limit" as const,
					groupByPod: true,
					...window,
					bucketSeconds: bucketSecondsOf(valueOf(queries.overview) ?? [], window),
				}
			},
		},
		chartRuntime: { query: LoadChartRuntime, args: () => ({}) },
		themeColors: { query: ReadThemeColors, args: () => ({ tokens: INFRA_CHART_TOKENS }) },
	},
})

/** The lens URL: the picked service's page, or the section index with nothing picked. */
const lensHref = (serviceName: string | null, search: ServiceLensProps["search"]) =>
	serviceName === null
		? hrefOf(AppRoute.InfraKubernetesServices({ search }))
		: hrefOf(AppRoute.InfraKubernetesService({ serviceName, search }))

const navigate = (props: ServiceLensProps, search: ServiceLensProps["search"]) =>
	Navigate.make({ url: lensHref(props.serviceName, search), isReplace: false })

export const ServiceLensPageNoDeps = ServiceLensDef.make({
	init: ($) => $.set({ chartsOf: null, charts: {}, ...initFrame() }),
	update: {
		ClickedRetryOverview: ($) => $.run(RetryLensOverview.make({})),
		ClickedRetryPods: ($) => $.run(RetryInfraPods.make({})),
		GotChartMessage: ($, { id, message }) => {
			const charts = $.model.chartsOf === $.props.serviceName ? $.model.charts : {}
			return $.evolve({
				chartsOf: $.props.serviceName,
				charts: { ...charts, [id]: Chart.update(charts[id] ?? Chart.init(), message) },
			})
		},
		GotLinkedCursor: ($) => $.model,
		// The window re-reads up to now; a custom range cannot move, so its reads refetch too.
		ClickedReload: ($) => {
			const refreshVersion = Num.increment($.model.refreshVersion)
			return $.evolve({ refreshVersion, isReloading: true })
				.run(RefreshInfra.make({}))
				.run(CompleteLensReloadSpin.make({ version: refreshVersion }))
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
		ClosedRailSheet: ($) => $.run(CloseRailSheet.make({})),
	},
	subscriptions: ($) => [
		reportBreadcrumbs(
			kubernetesBreadcrumbs(
				"services",
				$.props.search,
				$.props.serviceName === null ? [] : [{ label: $.props.serviceName }],
			),
		),
		reportRails(FILTER_RAIL),
	],
	view: (h, model) => {
		const props = h.props
		const queries = h.queries
		const { serviceName, search } = props
		const window = windowOf(queries.window)
		const rail = railState(queries.names, queries.workloads)
		const isChartReady = AsyncResult.isSuccess(queries.chartRuntime)
		return h.div.class("contents").children(
			DashboardPage(
				h,
				{
					title: "Kubernetes",
					description:
						"One service beside the nodes and pods it runs on, to tell its own faults from the cluster's.",
					titleContent:
						serviceName === null
							? undefined
							: DetailTitle(h, { kind: ["Service"], title: [serviceName] }),
					actions: FrameControls(h, {
						id: "infra-lens-time-range",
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
					tabs: KubernetesViewTabs(h, "services", search),
					filtersLabel: "Services",
					filters: LensRail(h, rail, serviceName ?? undefined, search),
					filtersWidth: "w-72",
					rails: railSheetsOf(props, Msg.ClosedRailSheet()),
				},
				[
					serviceName === null
						? PickAService(h, rail)
						: LensBody(h, {
								serviceName,
								search,
								timeZone: props.context.timeZone,
								window,
								linked: queries.linked,
								overview: queries.overview,
								cpu: queries.cpu,
								pods: queries.pods,
								theme:
									AsyncResult.isSuccess(queries.themeColors) && isChartReady
										? queries.themeColors.value
										: null,
								charts: model.chartsOf === serviceName ? model.charts : {},
								onChart: (id, message) => Msg.GotChartMessage({ id, message }),
								onLinkedCursor: (message) => Msg.GotLinkedCursor({ message }),
								onRetryOverview: Msg.ClickedRetryOverview(),
								onRetryPods: Msg.ClickedRetryPods(),
							}),
				],
			),
		)
	},
})

export const ServiceLensPage = ServiceLensPageNoDeps.pipe(
	Component.provide([
		ResolveInfraWindow.layer,
		ListLensServiceNames.layer,
		ListServiceWorkloads.layer,
		ReadLensServiceOverview.layer,
		ListInfraPods.layer,
		ReadWorkloadSeries.layer,
		LoadChartRuntime.layer,
		ReadThemeColors.layer,
		RefreshInfra.layer,
		RetryLensOverview.layer,
		RetryInfraPods.layer,
		...appRequestsLayer,
	]),
)
