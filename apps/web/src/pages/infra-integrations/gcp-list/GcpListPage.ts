// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** `/infra/gcp`: the Google Cloud workloads by view, and the resource inventory. */
import { Component, Subscription } from "effect/ui"
import { Number as Num, Clock, Duration, Effect, Stream } from "effect"
import { AsyncResult } from "effect/reactivity"
import { pollTicks } from "../../../data/poll"
import { AppRoute, hrefOf } from "../../../route"
import { platformSource } from "../../../root/shell/source-link"
import { appRequestsLayer, Navigate, ShowToast } from "../../../app-requests"
import { reportSource } from "../../../chrome"
import { DashboardPage } from "../../../kit/DashboardPage"
import { DetailTitle } from "../../../kit/DetailHeader"
import { rejectedRangeTitle } from "../../../kit/TimeRangePicker"
import { LoadChartRuntime, ReadThemeColors } from "../../../queries/chart-env"
import {
	ReadGcpFleet,
	ReadGcpResources,
	ReadGcpSparks,
	RefreshGcpFleet,
	RefreshGcpInfra,
	RefreshGcpResources,
	RefreshGcpStatus,
} from "../../../queries/gcp-infra"
import { ResolveInfraWindow } from "../../../queries/infra"
import { GcpStatus } from "../../../queries/integrations"
import { FrameControls, initFrame, pickedSearch, resetSearch, windowOf } from "../../infra/kit/Frame"
import { valueOf } from "../../infra/kit/results"
import {
	CompleteGcpReloadSpin,
	DEFAULT_PRESET,
	GcpListDef,
	GcpListMessage as Msg,
	type GcpSearch,
} from "./def"
import { isSettling, metricsConnectors, noticeOf, pageStateOf } from "./derive"
import { gcpListContent } from "./view"

// The status while connected (faster while a connection settles), the fleet while waiting on a
// first read or quiet, the inventory while it is empty; the live clock ages timed connector states.
const SETTLING_REFRESH = Duration.seconds(10)
const STEADY_REFRESH = Duration.seconds(60)
const WAITING_REFRESH = Duration.seconds(30)
const EMPTY_RESOURCES_REFRESH = Duration.seconds(30)
const LIVE_CLOCK = Duration.seconds(30)

const TITLE = "Google Cloud"

const hrefOfSearch = (search: GcpSearch) => hrefOf(AppRoute.InfraGcp({ search }))

/** A view of its own replaces a link's old `?tab=`, and starts unscoped and unsearched. */
const viewSearch = (search: GcpSearch, view: string): GcpSearch => ({
	...search,
	view,
	tab: undefined,
	scope: undefined,
	q: undefined,
})

/** The view tab's link. */
export const viewHref = (search: GcpSearch, view: string): string => hrefOfSearch(viewSearch(search, view))

const navigate = (search: GcpSearch) => Navigate.make({ url: hrefOfSearch(search), isReplace: false })

/** A resource filter picked a value: "all" leaves the URL. */
const resourceFilter = (search: GcpSearch, key: "type" | "project", value: string) =>
	navigate({ ...search, [key]: value === "all" ? undefined : value })

const every = <M>(interval: Duration.Duration, message: M) => Stream.map(pollTicks(interval), () => message)

export const GcpListPageNoDeps = GcpListDef.make({
	init: ($) => $.set({ tickedMs: null, ...initFrame() }),
	update: {
		TickedLiveClock: ($, { nowMs }) => $.evolve({ tickedMs: nowMs }),
		TickedStatusRefresh: ($) => $.run(RefreshGcpStatus.make({})),
		ClickedRetryStatus: ($) => $.run(RefreshGcpStatus.make({})),
		TickedFleetRefresh: ($) => $.run(RefreshGcpFleet.make({})),
		ClickedRetryFleet: ($) => $.run(RefreshGcpFleet.make({})),
		TickedResourcesRefresh: ($) => $.run(RefreshGcpResources.make({})),
		ClickedRetryResources: ($) => $.run(RefreshGcpResources.make({})),
		ClickedScope: ($, { scope }) => $.run(navigate({ ...$.props.search, scope })),
		ChangedSearch: ($, { value }) =>
			$.run(navigate({ ...$.props.search, q: value === "" ? undefined : value })),
		ClickedClearSearch: ($) => $.run(navigate({ ...$.props.search, q: undefined })),
		ClickedClearRegion: ($) =>
			$.run(navigate({ ...$.props.search, region: undefined, scope: undefined })),
		SelectedProject: ($, { project }) =>
			$.run(navigate({ ...$.props.search, project, scope: undefined })),
		ClickedManageConnections: ($) =>
			$.run(
				Navigate.make({
					url: hrefOf(AppRoute.SourcesNew({ search: { integration: "gcp" } })),
					isReplace: false,
				}),
			),
		SelectedResourceType: ($, { value }) => $.run(resourceFilter($.props.search, "type", value)),
		SelectedResourceProject: ($, { value }) => $.run(resourceFilter($.props.search, "project", value)),
		// Sparklines draw no focus or tooltip: their chart state is never read.
		GotSparklineMessage: ($) => $.model,
		ClickedReload: ($) => {
			const refreshVersion = Num.increment($.model.refreshVersion)
			return $.evolve({ refreshVersion, isReloading: true })
				.run(RefreshGcpInfra.make({}))
				.run(CompleteGcpReloadSpin.make({ version: refreshVersion }))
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
	},
	subscriptions: ($) => {
		const window = windowOf($.queries.window)
		const nowMs = $.model.tickedMs ?? window?.nowMs ?? 0
		const status = valueOf($.queries.status)
		const fleet = valueOf($.queries.fleet)
		const state = status === null ? null : pageStateOf(status, nowMs)
		const cadence =
			status === null || status.connectors.length === 0
				? "off"
				: isSettling(status, nowMs)
					? "settling"
					: "steady"
		const notice =
			status === null || state?._tag !== "Infra"
				? null
				: noticeOf(fleet, metricsConnectors(status), nowMs)
		const isFleetWaiting =
			notice?.kind === "waiting" || (notice?.kind === "quiet" && $.props.search.startTime === undefined)
		const resources = $.queries.resources
		const isResourcesEmpty = AsyncResult.isSuccess(resources) && resources.value.types.length === 0
		return [
			Subscription.make("gcp-live-clock", status !== null, (hasStatus) =>
				hasStatus
					? pollTicks(LIVE_CLOCK).pipe(
							Stream.mapEffect(() =>
								Effect.map(Clock.currentTimeMillis, (tickMs) =>
									Msg.TickedLiveClock({ nowMs: tickMs }),
								),
							),
						)
					: Stream.empty,
			),
			Subscription.make("gcp-status-refresh", cadence, (current) =>
				current === "off"
					? Stream.empty
					: every(
							current === "settling" ? SETTLING_REFRESH : STEADY_REFRESH,
							Msg.TickedStatusRefresh(),
						),
			),
			Subscription.make("gcp-fleet-refresh", isFleetWaiting, (waiting) =>
				waiting ? every(WAITING_REFRESH, Msg.TickedFleetRefresh()) : Stream.empty,
			),
			Subscription.make("gcp-resources-refresh", isResourcesEmpty, (empty) =>
				empty ? every(EMPTY_RESOURCES_REFRESH, Msg.TickedResourcesRefresh()) : Stream.empty,
			),
			reportSource(platformSource("gcp")),
		]
	},
	view: (h, model) => {
		const search = h.props.search
		const window = windowOf(h.queries.window)
		const page = gcpListContent(h, {
			search,
			queries: h.queries,
			nowMs: model.tickedMs ?? window?.nowMs ?? 0,
			viewHref: (view) => viewHref(search, view),
		})
		return h.div.class("contents").children(
			DashboardPage(
				h,
				{
					gap: "lg",
					titleContent: DetailTitle(h, {
						title: [TITLE],
						description:
							page.header.description === undefined || page.header.description === ""
								? undefined
								: [page.header.description],
						trailing: page.header.trailing,
					}),
					tabs: page.tabs,
					actions: FrameControls(h, {
						id: "gcp-time-range",
						search,
						defaultPreset: DEFAULT_PRESET,
						window,
						isReloading: model.isReloading,
						isFailed: page.isFailed === true,
						onReset: Msg.ClickedResetTimeRange(),
						onReload: Msg.ClickedReload(),
						onPick: (patch) => Msg.PickedTimeRange({ patch }),
						onReject: (maxRangeSeconds) => Msg.RejectedTimeRange({ maxRangeSeconds }),
					}),
				},
				page.body,
			),
		)
	},
})

export const GcpListPage = GcpListPageNoDeps.pipe(
	Component.provide([
		ResolveInfraWindow.layer,
		GcpStatus.layer,
		ReadGcpFleet.layer,
		ReadGcpSparks.layer,
		ReadGcpResources.layer,
		LoadChartRuntime.layer,
		ReadThemeColors.layer,
		RefreshGcpInfra.layer,
		RefreshGcpStatus.layer,
		RefreshGcpFleet.layer,
		RefreshGcpResources.layer,
		...appRequestsLayer,
	]),
)
