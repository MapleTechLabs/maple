/** `/infra/hosts/$hostName`: one host's header, stats, attributes and metric strips (Effect UI). */
import { Component, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { ChartRuntime } from "@maple/views/charts/chart-runtime"
import { INFRA_CHART_TOKENS } from "@maple/views/charts/infra-metric-series"
import * as Chart from "@maple/views/kit/charts/Chart"
import { LinkedCursorMessage } from "@maple/views/kit/charts/LinkedCursor"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { HStack } from "@maple/views/kit/Stack"
import { Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { bucketSecondsForRange } from "../kit/constants"
import { zoomSearchPatch } from "../../../kit/chart-zoom"
import { canWidenTimeRange, WIDEN_TIME_PRESET } from "../../../kit/time-controls"
import { pickTimeSearch, type TimeSearch } from "../../../kit/view-tabs"
import { AppRoute, hrefOf } from "../../../route"
import { InfraHostSearch } from "../../../route/search"
import { idSource } from "../../../root/shell/source-link"
import { appRequestsLayer, CloseRailSheet, Navigate } from "../../../app-requests"
import { reportBreadcrumbs, reportRails, reportSource } from "../../../chrome"
import { nativePageProps } from "../../../context"
import { DashboardPage, railSheetsOf } from "../../../kit/DashboardPage"
import { CONTEXT_RAIL } from "../../../outbox"
import { PageHeroParts } from "../../../kit/InfraDetailParts"
import { LoadChartRuntime, ReadThemeColors } from "../../../queries/chart-env"
import {
	HostMetric,
	ReadHostSeries,
	ReadHostSummary,
	ReadInstallIngestKey,
	RefreshInfra,
	ResolveInfraWindow,
	RetryHostSummary,
} from "../../../queries/infra"
import { effectiveTimeSearch } from "../kit/DetailPivots"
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
import { failureOf, valueOf } from "../kit/results"
import { type HostHeaderParts, HostDetailHeader, HostDetailHeaderLoading } from "./view-header"
import { HostMetadataPanel, MetricsPanel } from "./view-panels"

export const DEFAULT_PRESET = "1h"

export const HostDetailProps = nativePageProps({ hostName: Schema.String, search: InfraHostSearch })
export type HostDetailProps = typeof HostDetailProps.Type

export const HostDetailMessage = UiSchema.TaggedEnum({
	ClosedRailSheet: {},
	ClickedRetrySummary: {},
	ClickedWidenRange: {},
	ClickedOpenInstall: {},
	ClosedInstall: {},
	GotLinkedCursor: { message: LinkedCursorMessage },
	GotChartMessage: { metric: HostMetric, message: Chart.Message },
	...FrameMessageFields,
})
export type HostDetailMessage = typeof HostDetailMessage.Type
type Msg = HostDetailMessage
const Msg = HostDetailMessage

export const CompleteHostReloadSpin = reloadSpin("infra-host/CompleteReloadSpin", (version) =>
	Msg.CompletedReloadSpin({ version }),
)

type Window = Readonly<{ startTime: string; endTime: string }>

/** One metric's series args, once the window resolved. */
const seriesArgs = (
	props: HostDetailProps,
	window: AsyncResult.AsyncResult<{ readonly window: Window }, unknown>,
	metric: HostMetric,
) =>
	AsyncResult.isSuccess(window)
		? {
				orgId: props.context.orgId,
				hostName: props.hostName,
				metric,
				...window.value.window,
				bucketSeconds: bucketSecondsForRange(
					window.value.window.startTime,
					window.value.window.endTime,
				),
			}
		: undefined

const HostDetailDef = Html.component({
	name: "HostDetailPage",
	props: HostDetailProps,
	model: Schema.Struct({
		charts: Schema.Record(Schema.String, Chart.Model),
		isInstallOpen: Schema.Boolean,
		...FrameFields,
	}),
	message: HostDetailMessage,
	queries: {
		window: {
			query: ResolveInfraWindow,
			args: ({ props, model }) =>
				windowArgs(props.search, DEFAULT_PRESET, props.context.timeZone, model.refreshVersion),
		},
		summary: {
			query: ReadHostSummary,
			args: ({ props, queries }) =>
				AsyncResult.isSuccess(queries.window)
					? { orgId: props.context.orgId, hostName: props.hostName, ...queries.window.value.window }
					: undefined,
		},
		cpu: {
			query: ReadHostSeries,
			args: ({ props, queries }) => seriesArgs(props, queries.window, "cpu"),
		},
		memory: {
			query: ReadHostSeries,
			args: ({ props, queries }) => seriesArgs(props, queries.window, "memory"),
		},
		filesystem: {
			query: ReadHostSeries,
			args: ({ props, queries }) => seriesArgs(props, queries.window, "filesystem"),
		},
		network: {
			query: ReadHostSeries,
			args: ({ props, queries }) => seriesArgs(props, queries.window, "network"),
		},
		load15: {
			query: ReadHostSeries,
			args: ({ props, queries }) => seriesArgs(props, queries.window, "load15"),
		},
		// The charts paint once the chart library loaded and the theme's colours are read.
		chartRuntime: { query: LoadChartRuntime, args: () => ({}) },
		themeColors: { query: ReadThemeColors, args: () => ({ tokens: INFRA_CHART_TOKENS }) },
	},
})

/** Infrastructure, Hosts, then this host — preserving the active time window. */
export const breadcrumbsOf = (hostName: string, timeSearch: TimeSearch = {}) => [
	{ label: "Infrastructure", href: hrefOf(AppRoute.Infra({ search: timeSearch })) },
	{ label: "Hosts", href: hrefOf(AppRoute.InfraHosts({ search: timeSearch })) },
	{ label: hostName },
]

const navigate = (hostName: string, search: HostDetailProps["search"]) =>
	Navigate.make({ url: hrefOf(AppRoute.InfraHost({ hostName, search })), isReplace: false })

const INIT_CHART = Chart.init()

export const HostDetailPageNoDeps = HostDetailDef.make({
	init: ($) => $.set({ charts: {}, isInstallOpen: false, ...initFrame() }),
	update: {
		ClosedRailSheet: ($) => $.run(CloseRailSheet.make({})),
		ClickedRetrySummary: ($) => $.run(RetryHostSummary.make({})),
		ClickedWidenRange: ($) =>
			$.run(
				navigate($.props.hostName, {
					...$.props.search,
					startTime: undefined,
					endTime: undefined,
					timePreset: WIDEN_TIME_PRESET,
				}),
			),
		ClickedOpenInstall: ($) => $.evolve({ isInstallOpen: true }),
		ClosedInstall: ($) => $.evolve({ isInstallOpen: false }),
		// A push, so Back returns to the window the drag started in.
		GotLinkedCursor: ($, { message }) =>
			LinkedCursorMessage.match(message, {
				CompletedMountLinkedCursor: () => $.model,
				SelectedChartRange: (range) =>
					$.run(navigate($.props.hostName, { ...$.props.search, ...zoomSearchPatch(range) })),
			}),
		GotChartMessage: ($, { metric, message }) =>
			$.evolve({
				charts: {
					...$.model.charts,
					[metric]: Chart.update($.model.charts[metric] ?? INIT_CHART, message),
				},
			}),
		...frameHandlers({
			props: HostDetailProps,
			message: Msg,
			defaultPreset: DEFAULT_PRESET,
			navigate: (search, props) => navigate(props.hostName, search),
			reload: () => [RefreshInfra.make({})],
			completeSpin: (version) => CompleteHostReloadSpin.make({ version }),
		}),
	},
	subscriptions: ($) => [
		reportBreadcrumbs(breadcrumbsOf($.props.hostName, pickTimeSearch($.props.search))),
		reportRails(CONTEXT_RAIL),
		reportSource(idSource(valueOf($.queries.summary)?.sourceId ?? "")),
	],
	view: (h, model) => {
		const props = h.props
		const queries = h.queries
		const window = windowOf(queries.window)
		const nowMs = window?.nowMs ?? 0
		const timeZone = props.context.timeZone
		const summary = queries.summary
		const failure = failureOf(summary)
		const hero: HostHeaderParts<Msg> =
			failure !== null
				? {
						title: PageHeroParts(h, { kind: "Host", title: props.hostName, mono: true }).title,
						actions: [],
						body: ErrorState(h, {
							variant: "inline",
							failure,
							title: "Couldn't load host summary",
							onRetry: Msg.ClickedRetrySummary(),
						}),
					}
				: AsyncResult.isSuccess(summary)
					? HostDetailHeader(h, {
							summary: summary.value,
							hostName: props.hostName,
							nowMs,
							referenceTime: window?.window.endTime ?? "",
							timeSearch: pickTimeSearch(props.search),
							timeZone,
							canWiden: canWidenTimeRange(props.search, DEFAULT_PRESET),
							onWiden: Msg.ClickedWidenRange(),
						})
					: HostDetailHeaderLoading(h)
		const controls = FrameControls(h, {
			id: "infra-host-time-range",
			search: props.search,
			defaultPreset: DEFAULT_PRESET,
			window,
			timeZone: props.context.timeZone,
			isReloading: model.isReloading,
			isFailed: false,
			messages: Msg,
		})
		const loaded = valueOf(summary)
		const timeSearch = effectiveTimeSearch(props.search, DEFAULT_PRESET)
		return h.div.class("contents").children(
			DashboardPage(
				h,
				{
					titleContent: hero.title,
					actions:
						hero.actions.length === 0
							? controls
							: HStack(h, { gap: "2", wrap: true }).children(...hero.actions, controls),
					rails: railSheetsOf(h.props, Msg.ClosedRailSheet()),
					rightPanel: HostMetadataPanel(h, {
						hostName: props.hostName,
						summary,
						nowMs,
						timeZone,
						timeSearch,
					}),
					gap: "md",
				},
				[
					hero.body,
					MetricsPanel(h, {
						hostName: props.hostName,
						timeSearch,
						summary: loaded,
						series: {
							cpu: queries.cpu,
							memory: queries.memory,
							filesystem: queries.filesystem,
							network: queries.network,
							load15: queries.load15,
						},
						charts: model.charts,
						initChart: INIT_CHART,
						theme:
							AsyncResult.isSuccess(queries.themeColors) &&
							AsyncResult.isSuccess(queries.chartRuntime)
								? queries.themeColors.value
								: null,
						runtime: AsyncResult.isSuccess(queries.chartRuntime)
							? ChartRuntime.Ready()
							: ChartRuntime.Loading(),
						timeZone,
						onOpenInstall: Msg.ClickedOpenInstall(),
						onChart: (metric, message) => Msg.GotChartMessage({ metric, message }),
						onLinkedCursor: (message) => Msg.GotLinkedCursor({ message }),
						onRetry: Msg.ClickedReload(),
					}),
					InstallModal(h, {
						key: "infra-host-install",
						props: {
							id: "infra-host-install",
							orgId: props.context.orgId,
							defaultTab: "hosts",
							open: model.isInstallOpen,
						},
						onEmit: { RequestedClose: () => Msg.ClosedInstall() },
					}),
				],
			),
		)
	},
})

export const HostDetailPage = HostDetailPageNoDeps.pipe(
	Component.provide([
		ResolveInfraWindow.layer,
		ReadHostSummary.layer,
		ReadHostSeries.layer,
		ReadInstallIngestKey.layer,
		LoadChartRuntime.layer,
		ReadThemeColors.layer,
		RefreshInfra.layer,
		RetryHostSummary.layer,
		...appRequestsLayer,
	]),
)
