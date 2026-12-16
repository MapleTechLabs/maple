// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** `/infra/railway/$serviceId`: one service's usage; a new service id is a new instance. */
import { Component, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import * as Chart from "@maple/views/charts/chart"
import { LinkedCursorMessage } from "@maple/views/kit/charts/LinkedCursor"
import { chartBucketSeconds, INFRA_CHART_TOKENS } from "@maple/views/charts/infra-metric-series"
import { Number as Num, Array as Arr, Option, Predicate, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import type { RailwayServiceRow } from "../model/railway/model"
import { PROVIDERS } from "../../../kit/providers"
import { zoomSearchPatch } from "../../../kit/chart-zoom"
import { AppRoute, hrefOf } from "../../../route"
import { InfraRailwayServiceSearch } from "../../../route/search"
import { appRequestsLayer, Navigate, ShowToast } from "../../../app-requests"
import { reportBreadcrumbs, reportSource } from "../../../chrome"
import { nativePageProps } from "../../../context"
import { DashboardPage } from "../../../kit/DashboardPage"
import { HeroChip, PageHeroParts } from "../../../kit/InfraDetailParts"
import { rejectedRangeTitle, TimeSearchPatch } from "../../../kit/TimeRangePicker"
import { LoadChartRuntime, ReadThemeColors } from "../../../queries/chart-env"
import { ResolveInfraWindow } from "../../../queries/infra"
import {
	ListRailwayServices,
	ListTracedServices,
	ReadRailwaySeries,
	RefreshRailway,
} from "../../../queries/railway"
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
import { Charts, Stats, TracedChip } from "./view"

export const DEFAULT_PRESET = "6h"

export const RailwayServiceProps = nativePageProps({
	serviceId: Schema.String,
	search: InfraRailwayServiceSearch,
})
type RailwayServiceProps = typeof RailwayServiceProps.Type
type Search = RailwayServiceProps["search"]

export const RailwayServiceMessage = UiSchema.TaggedEnum({
	ClickedRetryTimeseries: {},
	ClickedReload: {},
	CompletedReloadSpin: { version: Schema.Number },
	ClickedResetTimeRange: {},
	PickedTimeRange: { patch: TimeSearchPatch },
	RejectedTimeRange: { maxRangeSeconds: Schema.Number },
	GotLinkedCursor: { message: LinkedCursorMessage },
	GotChartMessage: { chartId: Schema.String, message: Chart.Message },
})

export const CompleteRailwayServiceReloadSpin = reloadSpin("railway-service/CompleteReloadSpin", (version) =>
	RailwayServiceMessage.CompletedReloadSpin({ version }),
)

const windowFields = (props: RailwayServiceProps, window: { startTime: string; endTime: string }) => ({
	orgId: props.context.orgId,
	startTime: window.startTime,
	endTime: window.endTime,
})

const RailwayServiceDef = Html.component({
	name: "RailwayServicePage",
	props: RailwayServiceProps,
	model: Schema.Struct({ charts: Schema.Record(Schema.String, Chart.Model), ...FrameFields }),
	message: RailwayServiceMessage,
	queries: {
		window: {
			query: ResolveInfraWindow,
			args: ({ props, model }) =>
				windowArgs(props.search, DEFAULT_PRESET, props.context.timeZone, model.refreshVersion),
		},
		// The service's own row (limits, replicas) comes from the fleet read.
		services: {
			query: ListRailwayServices,
			args: ({ props, queries }) =>
				AsyncResult.isSuccess(queries.window)
					? windowFields(props, queries.window.value.window)
					: undefined,
		},
		series: {
			query: ReadRailwaySeries,
			args: ({ props, queries }) => {
				if (!AsyncResult.isSuccess(queries.window)) return undefined
				const window = queries.window.value.window
				return {
					...windowFields(props, window),
					environmentId: props.search.environmentId,
					serviceId: props.serviceId,
					bucketSeconds: Num.ReducerMax.combine(
						60,
						chartBucketSeconds(window.startTime, window.endTime),
					),
				}
			},
		},
		traced: {
			query: ListTracedServices,
			args: ({ props, queries }) =>
				AsyncResult.isSuccess(queries.window)
					? windowFields(props, queries.window.value.window)
					: undefined,
		},
		// The charts paint once the chart library loaded and the theme's colours are read.
		chartRuntime: { query: LoadChartRuntime, args: () => ({}) },
		themeColors: { query: ReadThemeColors, args: () => ({ tokens: INFRA_CHART_TOKENS }) },
	},
})

const INIT_CHART = Chart.init()

/** The service's row in the fleet read, once loaded. */
export const serviceOf = (
	rows: ReadonlyArray<RailwayServiceRow> | null,
	serviceId: string,
	environmentId: string,
): RailwayServiceRow | null =>
	rows === null
		? null
		: Option.getOrNull(
				Arr.findFirst(
					rows,
					(row) => row.serviceId === serviceId && row.environmentId === environmentId,
				),
			)

export const titleOf = (service: RailwayServiceRow | null, serviceId: string): string =>
	service === null || service.serviceName === "" ? serviceId : service.serviceName

const navigate = (serviceId: string, search: Search) =>
	Navigate.make({ url: hrefOf(AppRoute.InfraRailwayService({ serviceId, search })), isReplace: false })

export const RailwayServicePageNoDeps = RailwayServiceDef.make({
	init: ($) => $.set({ charts: {}, ...initFrame() }),
	update: {
		ClickedRetryTimeseries: ($) => $.run(RefreshRailway.make({})),
		// The window re-reads up to now; a custom range cannot move, so its reads refetch too.
		ClickedReload: ($) => {
			const refreshVersion = Num.increment($.model.refreshVersion)
			return $.evolve({ refreshVersion, isReloading: true })
				.run(RefreshRailway.make({}))
				.run(CompleteRailwayServiceReloadSpin.make({ version: refreshVersion }))
		},
		CompletedReloadSpin: ($, { version }) =>
			version === $.model.refreshVersion ? $.evolve({ isReloading: false }) : $.model,
		ClickedResetTimeRange: ($) =>
			$.run(navigate($.props.serviceId, resetSearch($.props.search, DEFAULT_PRESET))),
		PickedTimeRange: ($, { patch }) =>
			$.run(navigate($.props.serviceId, pickedSearch($.props.search, patch))),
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
					$.run(navigate($.props.serviceId, { ...$.props.search, ...zoomSearchPatch(range) })),
			}),
		GotChartMessage: ($, { chartId, message }) =>
			$.evolve({
				charts: {
					...$.model.charts,
					[chartId]: Chart.update($.model.charts[chartId] ?? INIT_CHART, message),
				},
			}),
	},
	subscriptions: ($) => {
		const service = serviceOf(
			valueOf($.queries.services),
			$.props.serviceId,
			$.props.search.environmentId,
		)
		return [
			reportBreadcrumbs([
				{ label: "Infrastructure", href: "/infra" },
				{ label: PROVIDERS.railway.name, href: PROVIDERS.railway.infraHref },
				{ label: titleOf(service, $.props.serviceId) },
			]),
			reportSource({ _tag: "Platform", platform: "railway" }),
		]
	},
	view: (h, model) => {
		const props = h.props
		const queries = h.queries
		const search = props.search
		const service = serviceOf(valueOf(queries.services), props.serviceId, search.environmentId)
		const hero = PageHeroParts(h, {
			kind: "Service",
			title: titleOf(service, props.serviceId),
			description: "Resource usage for this Railway service, summed across its replicas.",
			meta:
				service === null
					? undefined
					: Arr.filter(
							[
								HeroChip(h, service.projectName),
								HeroChip(h, service.environmentName),
								TracedChip(h, valueOf(queries.traced), service, search),
							],
							Predicate.isNotNull,
						),
		})
		const isChartReady =
			AsyncResult.isSuccess(queries.themeColors) && AsyncResult.isSuccess(queries.chartRuntime)
		return h.div.class("contents").children(
			DashboardPage(
				h,
				{
					gap: "md",
					titleContent: hero.title,
					actions: FrameControls(h, {
						id: "railway-service-time-range",
						search,
						defaultPreset: DEFAULT_PRESET,
						window: windowOf(queries.window),
						isReloading: model.isReloading,
						isFailed: false,
						onReset: RailwayServiceMessage.ClickedResetTimeRange(),
						onReload: RailwayServiceMessage.ClickedReload(),
						onPick: (patch) => RailwayServiceMessage.PickedTimeRange({ patch }),
						onReject: (maxRangeSeconds) =>
							RailwayServiceMessage.RejectedTimeRange({ maxRangeSeconds }),
					}),
				},
				[
					hero.body,
					service === null ? null : Stats(h, service),
					Charts(h, {
						series: queries.series,
						theme:
							isChartReady && AsyncResult.isSuccess(queries.themeColors)
								? queries.themeColors.value
								: null,
						charts: model.charts,
						initChart: INIT_CHART,
						timeZone: props.context.timeZone,
						onChart: (chartId, message) =>
							RailwayServiceMessage.GotChartMessage({ chartId, message }),
						onLinkedCursor: (message) => RailwayServiceMessage.GotLinkedCursor({ message }),
						onRetry: RailwayServiceMessage.ClickedRetryTimeseries(),
					}),
				],
			),
		)
	},
})

export const RailwayServicePage = RailwayServicePageNoDeps.pipe(
	Component.provide([
		ResolveInfraWindow.layer,
		ListRailwayServices.layer,
		ReadRailwaySeries.layer,
		ListTracedServices.layer,
		RefreshRailway.layer,
		LoadChartRuntime.layer,
		ReadThemeColors.layer,
		...appRequestsLayer,
	]),
)
