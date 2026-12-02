// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** `/infra/railway`: Railway services, or the connect card while no token is saved. */
import { Component, Subscription, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { formatBytes } from "@maple/ui/lib/format"
import { refreshingClass } from "@maple/ui/lib/refreshing"
import { cn } from "@maple/ui/lib/utils"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Icon } from "@maple/views/kit/Icon"
import { FilteredEmpty } from "@maple/views/kit/SignalEmptyState"
import { Tooltip, TooltipPortal } from "@maple/views/kit/Tooltip"
import type { RailwayIntegrationStatus } from "@maple/domain/http"
import { Array as Arr, Duration, Schema, Stream } from "effect"
import { AsyncResult } from "effect/reactivity"
import { pollTicks } from "../../../../data/poll"
import {
	filterServices,
	formatVcpu,
	hasConfiguredLimits,
	unsyncedEnvironments,
} from "../../../../page/infra-integrations/railway/list/derive"
import { SortKey } from "../../../../page/infra-integrations/railway/list/model"
import type { RailwayServiceRow } from "../../../../page/infra-integrations/railway/model"
import { countLabel } from "../../../../page/infra/kit/page-parts"
import { providerBrand } from "../../../../page/kit/providers"
import { nextSort, sortStateOf } from "../../../../page/kit/table-sort"
import { AppRoute, hrefOf } from "../../../../route"
import { InfraRailwaySearch } from "../../../../route/search"
import { appRequestsLayer, Navigate, ShowToast } from "../../../app-requests"
import { reportSource } from "../../../chrome"
import { nativePageProps } from "../../../context"
import { DashboardPage } from "../../../kit/DashboardPage"
import { AvgPeakContent } from "../../../kit/InfraCells"
import { SearchToolbar } from "../../../kit/InfraListParts"
import { IntegrationConnectCta, IntegrationNotConnected } from "../../../kit/IntegrationEmpty"
import { rejectedRangeTitle, TimeSearchPatch } from "../../../kit/TimeRangePicker"
import { ResolveInfraWindow } from "../../../queries/infra"
import { RailwayStatus } from "../../../queries/integrations"
import { ListRailwayServices, RefreshRailway, RefreshRailwayStatus } from "../../../queries/railway"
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
import { RailwayFleetBand, RailwayFleetBandLoading } from "./RailwayFleetBand"
import { type Clock, NOTE, RailwayTable, RailwayTableLoading, triggerIds } from "./RailwayTable"

export const DEFAULT_PRESET = "6h"

/** Re-reads while the page is empty, so a just-connected account fills in without a reload. */
const EMPTY_REFRESH = Duration.seconds(15)

export const RailwayListProps = nativePageProps({ search: InfraRailwaySearch })
type RailwayListProps = typeof RailwayListProps.Type
type Search = RailwayListProps["search"]

export const RailwayListMessage = UiSchema.TaggedEnum({
	ChangedSearch: { value: Schema.String },
	ClickedClearSearch: {},
	ClickedSort: { key: SortKey },
	ClickedReload: {},
	CompletedReloadSpin: { version: Schema.Number },
	ClickedResetTimeRange: {},
	PickedTimeRange: { patch: TimeSearchPatch },
	RejectedTimeRange: { maxRangeSeconds: Schema.Number },
	ClickedRetryServices: {},
	/** While the list is empty (and the status while environments sync). */
	TickedEmptyRefresh: { includeStatus: Schema.Boolean },
})
type Msg = typeof RailwayListMessage.Type

const RailwayListModel = Schema.Struct({ sort: sortStateOf(SortKey), ...FrameFields })
type Model = typeof RailwayListModel.Type

export const CompleteRailwayReloadSpin = reloadSpin("railway-list/CompleteReloadSpin", (version) =>
	RailwayListMessage.CompletedReloadSpin({ version }),
)

const RailwayListDef = Html.component({
	name: "RailwayListPage",
	props: RailwayListProps,
	model: RailwayListModel,
	message: RailwayListMessage,
	queries: {
		window: {
			query: ResolveInfraWindow,
			args: ({ props, model }) =>
				windowArgs(props.search, DEFAULT_PRESET, props.context.timeZone, model.refreshVersion),
		},
		status: { query: RailwayStatus, args: ({ props }) => ({ orgId: props.context.orgId }) },
		// The services read starts once the status says connected; it keys on the window.
		services: {
			query: ListRailwayServices,
			args: ({ props, queries }) =>
				AsyncResult.isSuccess(queries.window) && valueOf(queries.status)?.connected === true
					? { orgId: props.context.orgId, ...queries.window.value.window }
					: undefined,
		},
	},
})

type H = Html.H<Msg>
type Services = AsyncResult.AsyncResult<ReadonlyArray<RailwayServiceRow>, LoadFailure>

const navigate = (search: Search) =>
	Navigate.make({ url: hrefOf(AppRoute.InfraRailway({ search })), isReplace: false })

const isEmpty = (services: Services): boolean =>
	AsyncResult.isSuccess(services) && services.value.length === 0

const isSyncing = (status: RailwayIntegrationStatus | null): boolean =>
	status !== null && !status.authFailed && unsyncedEnvironments(status.environments) > 0

type ListState = Readonly<{ search: Search; model: Model; status: RailwayIntegrationStatus; clock: Clock }>

/** The row tooltip's body for the trigger it is anchored to. */
const TooltipContent = (h: H, services: ReadonlyArray<RailwayServiceRow>, triggerId: string) =>
	Arr.flatMap(services, (row) => {
		const ids = triggerIds(row)
		if (triggerId === ids.memory)
			return [
				AvgPeakContent(h, {
					avg: row.memoryAvg,
					peak: row.memoryMax,
					format: formatBytes,
					note: NOTE,
				}),
			]
		if (triggerId === ids.cpu)
			return [AvgPeakContent(h, { avg: row.cpuAvg, peak: row.cpuMax, format: formatVcpu, note: NOTE })]
		return []
	})

const ServicesList = (
	h: H,
	state: ListState,
	services: ReadonlyArray<RailwayServiceRow>,
	isWaiting: boolean,
) => {
	const syncing = isSyncing(state.status)
	if (services.length === 0) {
		return IntegrationNotConnected(h, {
			icon: Icon(h, "RailwayIcon", { size: 16 }),
			title: syncing ? "Pulling your Railway metrics" : "No Railway metrics in this window",
			description: syncing
				? "Some environments haven't finished their first sync. This page updates on its own as they land."
				: "Services that ran in this window show up here. Try a wider time range, or check the connection for errors.",
			integration: "railway",
			actionLabel: "Check the connection",
			actionVariant: "outline",
		})
	}
	const query = state.search.q ?? ""
	const filtered = filterServices(services, query)
	return Tooltip(h, {
		key: "railway-row-tooltip",
		props: { id: "railway-row-tooltip" },
		view: (tooltip) =>
			h.div
				.attrs({
					class: cn("space-y-4", refreshingClass(isWaiting)),
					"aria-busy": isWaiting ? "true" : undefined,
				})
				.children(
					RailwayFleetBand(h, {
						services,
						environments: state.status.environments,
						authFailed: state.status.authFailed,
						...state.clock,
					}),
					SearchToolbar(h, {
						id: "railway-search",
						value: query,
						placeholder: "Search services…",
						onInput: (value) => RailwayListMessage.ChangedSearch({ value }),
						onClear: RailwayListMessage.ClickedClearSearch(),
						trailing:
							filtered.length === services.length
								? countLabel(services.length, services.length, "service")
								: `${filtered.length} of ${services.length} services`,
					}),
					filtered.length === 0
						? FilteredEmpty(h, {
								noun: "services",
								description: "Clear the search to see them all.",
							})
						: RailwayTable(h, {
								services: filtered,
								environments: state.status.environments,
								authFailed: state.status.authFailed,
								showLimits: hasConfiguredLimits(services),
								sort: state.model.sort,
								clock: state.clock,
								tooltip,
								onSort: (key) => RailwayListMessage.ClickedSort({ key }),
							}),
					TooltipPortal(h, tooltip)?.children(...TooltipContent(h, filtered, tooltip.triggerId)) ??
						null,
				),
	})
}

const ServicesLoading = (h: H) =>
	h.div.class("space-y-4").children(RailwayFleetBandLoading(h), RailwayTableLoading(h))

const ServicesError = (h: H, failure: LoadFailure) =>
	ErrorState(h, {
		failure,
		title: "Couldn't load Railway services",
		onRetry: RailwayListMessage.ClickedRetryServices(),
	})

const ServicesView = (h: H, state: ListState, services: Services) =>
	AsyncResult.matchWithError(services, {
		onInitial: () => ServicesLoading(h),
		onError: (failure) => ServicesError(h, failure),
		onDefect: (defect) => ServicesError(h, toLoadFailure(defect)),
		onSuccess: ({ value, waiting }) => ServicesList(h, state, value, waiting),
	})

const FEATURES = [
	{
		label: "Resources",
		title: "CPU and memory per replica",
		description: "Usage against limits for every service, sampled each minute.",
	},
	{
		label: "Network & disk",
		title: "Traffic and volumes",
		description: "Network in and out, volume and ephemeral disk usage.",
	},
	{
		label: "Correlation",
		title: "Next to your traces",
		description: "Metrics carry the Railway service name, so they line up with your telemetry.",
	},
]

/** Nothing connected: what this page will show, and the way to the connect flow. */
const RailwayConnectCta = (h: H) =>
	IntegrationConnectCta(h, {
		brand: providerBrand("railway"),
		features: FEATURES,
		hint: "Connecting pulls the last hour of metrics right away, then Maple keeps it fresh every 5 minutes.",
		label: "Connect Railway",
		href: hrefOf(AppRoute.SourcesNew({ search: { integration: "railway" } })),
	})

/** Keeps the last loaded status when a refetch fails. */
const StatusView = (
	h: H,
	state: Omit<ListState, "status">,
	status: AsyncResult.AsyncResult<RailwayIntegrationStatus, LoadFailure>,
	services: Services,
) => {
	const loaded = valueOf(status)
	if (loaded !== null)
		return loaded.connected
			? ServicesView(h, { ...state, status: loaded }, services)
			: RailwayConnectCta(h)
	return AsyncResult.matchWithError(status, {
		onInitial: () => RailwayFleetBandLoading(h),
		onError: (failure) => ErrorState(h, { failure }),
		onDefect: (defect) => ErrorState(h, { failure: toLoadFailure(defect) }),
		onSuccess: () => RailwayFleetBandLoading(h),
	})
}

export const RailwayListPageNoDeps = RailwayListDef.make({
	init: ($) => $.set({ sort: { key: "memoryMax", dir: "desc" }, ...initFrame() }),
	update: {
		ChangedSearch: ($, { value }) =>
			$.run(navigate({ ...$.props.search, q: value === "" ? undefined : value })),
		ClickedClearSearch: ($) => $.run(navigate({ ...$.props.search, q: undefined })),
		ClickedSort: ($, { key }) =>
			$.evolve({ sort: nextSort($.model.sort, key, { stringKeys: ["displayName"] }) }),
		// The window re-reads up to now; a custom range cannot move, so its read refetches too.
		ClickedReload: ($) => {
			const refreshVersion = $.model.refreshVersion + 1
			return $.evolve({ refreshVersion, isReloading: true })
				.run(RefreshRailway.make({}))
				.run(CompleteRailwayReloadSpin.make({ version: refreshVersion }))
		},
		CompletedReloadSpin: ($, { version }) =>
			version === $.model.refreshVersion ? $.evolve({ isReloading: false }) : $.model,
		ClickedResetTimeRange: ($) => $.run(navigate(resetSearch($.props.search, DEFAULT_PRESET))),
		PickedTimeRange: ($, { patch }) => $.run(navigate(pickedSearch($.props.search, patch))),
		RejectedTimeRange: ($, { maxRangeSeconds }) =>
			$.run(
				ShowToast.make({
					type: "error",
					title: rejectedRangeTitle(maxRangeSeconds),
					description: "",
				}),
			),
		ClickedRetryServices: ($) => $.run(RefreshRailway.make({})),
		TickedEmptyRefresh: ($, { includeStatus }) =>
			includeStatus
				? $.run(RefreshRailway.make({})).run(RefreshRailwayStatus.make({}))
				: $.run(RefreshRailway.make({})),
	},
	subscriptions: ($) => {
		const empty = isEmpty($.queries.services)
		const includeStatus = empty && isSyncing(valueOf($.queries.status))
		return [
			reportSource({ _tag: "Platform", platform: "railway" }),
			Subscription.make(
				"railway-empty-refresh",
				empty ? (includeStatus ? "syncing" : "empty") : "idle",
				(state) =>
					state === "idle"
						? Stream.empty
						: pollTicks(EMPTY_REFRESH).pipe(
								Stream.map(() =>
									RailwayListMessage.TickedEmptyRefresh({
										includeStatus: state === "syncing",
									}),
								),
							),
			),
		]
	},
	view: (h, model) => {
		const props = h.props
		const search = props.search
		const window = windowOf(h.queries.window)
		const clock = { nowMs: window?.nowMs ?? 0, timeZone: props.context.timeZone }
		return DashboardPage(
			h,
			{
				gap: "lg",
				title: "Railway",
				description:
					"CPU, memory, network and disk for every Railway service, polled from Railway's metrics API.",
				actions: FrameControls(h, {
					id: "railway-time-range",
					search,
					defaultPreset: DEFAULT_PRESET,
					window,
					isReloading: model.isReloading,
					isFailed: false,
					onReset: RailwayListMessage.ClickedResetTimeRange(),
					onReload: RailwayListMessage.ClickedReload(),
					onPick: (patch) => RailwayListMessage.PickedTimeRange({ patch }),
					onReject: (maxRangeSeconds) => RailwayListMessage.RejectedTimeRange({ maxRangeSeconds }),
				}),
			},
			[StatusView(h, { search, model, clock }, h.queries.status, h.queries.services)],
		)
	},
})

export const RailwayListPage = RailwayListPageNoDeps.pipe(
	Component.provide([
		ResolveInfraWindow.layer,
		RailwayStatus.layer,
		ListRailwayServices.layer,
		RefreshRailway.layer,
		RefreshRailwayStatus.layer,
		...appRequestsLayer,
	]),
)
