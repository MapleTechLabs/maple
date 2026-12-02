// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** `/infra/cloudflare`: zones, Workers and queues, or why there are none yet. */
import { Component, Subscription } from "@effect/ui"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Array as Arr, Clock, Duration, Effect, Stream } from "effect"
import { AsyncResult } from "effect/reactivity"
import { pollTicks } from "../../../../data/poll"
import { cloudflareAccounts } from "../../../../page/infra-integrations/cloudflare/accounts"
import type { Status } from "../../../../page/infra-integrations/cloudflare/data"
import { ingestPhaseOf } from "../../../../page/infra-integrations/cloudflare/ingest"
import { nextSort } from "../../../../page/kit/table-sort"
import { providerBrand } from "../../../../page/kit/providers"
import { AppRoute, hrefOf } from "../../../../route"
import { CLOUDFLARE_VIEWS } from "../../../../route/search"
import { platformSource } from "../../../root/shell/source-link"
import { appRequestsLayer, Navigate, ShowToast } from "../../../app-requests"
import { reportSource } from "../../../chrome"
import { DashboardPage } from "../../../kit/DashboardPage"
import { DetailTitle } from "../../../kit/DetailHeader"
import { HeroFieldChip, IntegrationConnectCta } from "../../../kit/InfraIntegrationParts"
import { ViewTabStrip } from "../../../kit/InfraListParts"
import { rejectedRangeTitle } from "../../../kit/TimeRangePicker"
import { LoadChartRuntime, ReadThemeColors } from "../../../queries/chart-env"
import {
	ReadCloudflarePlatform,
	ReadCloudflareUsage,
	ReadCloudflareWorkers,
	ReadCloudflareZones,
	ReadCloudflareZoneSeries,
	RefreshCloudflareIngest,
	RefreshCloudflareInfra,
} from "../../../queries/cloudflare-infra"
import { ResolveInfraWindow } from "../../../queries/infra"
import { CloudflareStatus } from "../../../queries/integrations"
import { FrameControls, initFrame, pickedSearch, resetSearch, windowOf } from "../../infra/kit/Frame"
import { failureOf, valueOf } from "../../infra/kit/results"
import { AccountMenu } from "./Accounts"
import {
	CloudflareListDef,
	CloudflareListMessage as Msg,
	type CloudflareSearch,
	CompleteCloudflareReloadSpin,
	DEFAULT_PRESET,
	type H,
} from "./def"
import { isNoTraffic, type ListData, listDataOf, type ListScope, listScopeOf } from "./derive"
import { IngestEmpty, NeedsPermissions } from "./ingest"
import { type BodyInputs, BandLoading, ListBody, NoTraffic } from "./view"

/** The ingest poll, matched to the poller's own cadence. */
const INGEST_POLL = Duration.seconds(30)
/** "synced 2m ago" ages while the page stays open. */
const CLOCK_TICK = Duration.minutes(1)

const VIEW_LABEL = { zones: "Zones", workers: "Workers", queues: "Queues" } as const
const TITLE = "Cloudflare"
const DESCRIPTION = "Traffic, errors and cache for your zones and Workers."

const hrefOfSearch = (search: CloudflareSearch) => hrefOf(AppRoute.InfraCloudflare({ search }))

/** Switching view drops the scope and the search; the tab link and `ClickedView` both use it. */
const withView = (search: CloudflareSearch, view: CloudflareSearch["view"]): CloudflareSearch => ({
	...search,
	view,
	scope: undefined,
	q: undefined,
})

/** List state is written in place (a replace, not a new entry). */
const patch = (search: CloudflareSearch, next: Partial<CloudflareSearch>) =>
	Navigate.make({ url: hrefOfSearch({ ...search, ...next }), isReplace: true })

const navigate = (search: CloudflareSearch) => Navigate.make({ url: hrefOfSearch(search), isReplace: false })

const FEATURES = [
	{
		label: "Zone analytics",
		title: "Requests and cache per zone",
		description: "Traffic, cache hit rate and errors for every zone.",
	},
	{
		label: "Workers",
		title: "Scripts on the service map",
		description: "Every Worker appears as a node with request volume and errors next to your traces.",
	},
	{
		label: "DNS and security",
		title: "Firewall events with context",
		description: "DNS queries and WAF activity land alongside your traces and logs.",
	},
]

/** The title row's account chip: a picker over two or more accounts, a plain chip over one. */
const AccountChip = (h: H, scope: ListScope, singleAccountName: string | null) =>
	scope.multiAccount
		? AccountMenu(h, {
				accounts: scope.accounts,
				value: scope.accountId,
				onAccount: (accountId) => Msg.ClickedAccount({ accountId }),
				onManage: Msg.ClickedManageAccounts(),
			})
		: singleAccountName
			? HeroFieldChip(h, { label: "account", value: singleAccountName })
			: undefined

/** The view tabs, each with its count; empty views stay hidden. */
const ViewTabs = (h: H, search: CloudflareSearch, scope: ListScope) => {
	const views = Arr.filter(CLOUDFLARE_VIEWS, (v) => v === scope.view || scope.counts[v] !== 0)
	if (views.length < 2) return undefined
	return ViewTabStrip(
		h,
		"Cloudflare views",
		Arr.map(views, (v) => ({
			id: v,
			title: scope.counts[v] === null ? VIEW_LABEL[v] : `${VIEW_LABEL[v]} ${scope.counts[v]}`,
			href: hrefOfSearch(withView(search, v)),
		})),
		scope.view,
	)
}

/** The connection decides the body: the on-ramp, the scopes, the ingest states, then the data. */
const ConnectedBody = (h: H, status: Status, data: ListData, inputs: Omit<BodyInputs, "data">) => {
	if (!status.connected)
		return IntegrationConnectCta(h, {
			brand: providerBrand("cloudflare"),
			features: FEATURES,
			hint: "Read-only. Your zones and Workers appear here within about 15 minutes of connecting.",
			label: "Connect Cloudflare",
			href: hrefOf(AppRoute.SourcesNew({ search: { integration: "cloudflare" } })),
		})
	if (!status.analyticsCapable) return NeedsPermissions(h)
	if (isNoTraffic(data)) {
		// A connection that has never produced anything says why; a quiet window offers a wider one.
		const phase = inputs.phase
		if (phase !== null && phase.kind !== "live" && phase.kind !== "backfilling")
			return IngestEmpty(h, phase)
		return NoTraffic(h)
	}
	return ListBody(h, { ...inputs, data })
}

const isRefreshing = <A, E>(result: AsyncResult.AsyncResult<A, E>) =>
	AsyncResult.isSuccess(result) && result.waiting

export const CloudflareListPageNoDeps = CloudflareListDef.make({
	init: ($) =>
		$.set({
			zoneSort: { key: "requests", dir: "desc" },
			queueSort: { key: "backlogMessagesMax", dir: "desc" },
			tickedMs: null,
			...initFrame(),
		}),
	update: {
		TickedIngestPoll: ($) => $.run(RefreshCloudflareIngest.make({})),
		TickedClock: ($, { nowMs }) => $.evolve({ tickedMs: nowMs }),
		ClickedView: ($, { view }) => $.run(patch(withView($.props.search, view), {})),
		ClickedScope: ($, { scope }) => $.run(patch($.props.search, { scope })),
		ChangedSearch: ($, { value }) =>
			$.run(patch($.props.search, { q: value === "" ? undefined : value })),
		ClickedClearSearch: ($) => $.run(patch($.props.search, { q: undefined })),
		ToggledPreviews: ($) =>
			$.run(patch($.props.search, { previews: $.props.search.previews === true ? undefined : true })),
		ClickedAccount: ($, { accountId }) =>
			$.run(patch($.props.search, { account: accountId, scope: undefined })),
		ClickedManageAccounts: ($) =>
			$.run(
				Navigate.make({
					url: hrefOf(AppRoute.SourcesNew({ search: { integration: "cloudflare" } })),
					isReplace: false,
				}),
			),
		ClickedZoneSort: ($, { key }) =>
			$.evolve({ zoneSort: nextSort($.model.zoneSort, key, { stringKeys: ["zoneName"] }) }),
		ClickedQueueSort: ($, { key }) =>
			$.evolve({ queueSort: nextSort($.model.queueSort, key, { stringKeys: ["queueName"] }) }),
		ClickedRetryStatus: ($) => $.run(RefreshCloudflareIngest.make({})),
		ClickedReload: ($) => {
			const refreshVersion = $.model.refreshVersion + 1
			return $.evolve({ refreshVersion, isReloading: true })
				.run(RefreshCloudflareInfra.make({}))
				.run(CompleteCloudflareReloadSpin.make({ version: refreshVersion }))
		},
		CompletedReloadSpin: ($, { version }) =>
			version === $.model.refreshVersion ? $.evolve({ isReloading: false }) : $.model,
		ClickedResetTimeRange: ($) => $.run(navigate(resetSearch($.props.search, DEFAULT_PRESET))),
		PickedTimeRange: ($, { patch: picked }) => $.run(navigate(pickedSearch($.props.search, picked))),
		RejectedTimeRange: ($, { maxRangeSeconds }) =>
			$.run(
				ShowToast.make({
					type: "error",
					title: rejectedRangeTitle(maxRangeSeconds),
					description: "",
				}),
			),
		GotSparklineMessage: ($) => $.model,
	},
	subscriptions: ($) => {
		const status = valueOf($.queries.status)
		const nowMs = $.model.tickedMs ?? windowOf($.queries.window)?.nowMs ?? 0
		const phase = ingestPhaseOf(status, valueOf($.queries.usage), nowMs)
		const isSettling = phase !== null && phase.kind !== "live"
		return [
			Subscription.make("cloudflare-ingest-poll", isSettling, (settling) =>
				settling ? Stream.map(pollTicks(INGEST_POLL), () => Msg.TickedIngestPoll()) : Stream.empty,
			),
			Subscription.make("cloudflare-clock", status?.connected === true, (isConnected) =>
				isConnected
					? Stream.fromEffectRepeat(
							Effect.andThen(Effect.sleep(CLOCK_TICK), () =>
								Effect.map(Clock.currentTimeMillis, (tickMs) =>
									Msg.TickedClock({ nowMs: tickMs }),
								),
							),
						)
					: Stream.empty,
			),
			reportSource(platformSource("cloudflare")),
		]
	},
	view: (h, model) => {
		const props = h.props
		const search = props.search
		const queries = h.queries
		const window = windowOf(queries.window)
		const nowMs = model.tickedMs ?? window?.nowMs ?? 0
		const status = valueOf(queries.status)
		const data = listDataOf({
			zones: valueOf(queries.zones),
			timeseries: valueOf(queries.timeseries),
			workers: valueOf(queries.workers),
			platform: valueOf(queries.platform),
		})
		const accounts = cloudflareAccounts(status?.accounts ?? [], nowMs)
		const scope = listScopeOf(search, data, accounts)
		const hasData = status !== null && status.connected && status.analyticsCapable && !isNoTraffic(data)
		const inputs: Omit<BodyInputs, "data"> = {
			search,
			scope,
			phase: ingestPhaseOf(status, valueOf(queries.usage), nowMs),
			zoneSort: model.zoneSort,
			queueSort: model.queueSort,
			spark: {
				theme: valueOf(queries.themeColors),
				isChartReady: AsyncResult.isSuccess(queries.chartRuntime),
			},
			waiting: {
				zones: isRefreshing(queries.zones),
				workers: isRefreshing(queries.workers),
				platform: isRefreshing(queries.platform),
			},
		}
		const statusFailure = failureOf(queries.status)
		const body =
			status !== null
				? ConnectedBody(h, status, data, inputs)
				: statusFailure !== null
					? ErrorState(h, { failure: statusFailure })
					: BandLoading(h)
		return h.div.class("contents").children(
			DashboardPage(
				h,
				{
					gap: "lg",
					titleContent: DetailTitle(h, {
						title: [TITLE],
						trailing: hasData ? AccountChip(h, scope, status?.accountName ?? null) : undefined,
						description: [DESCRIPTION],
					}),
					actions: FrameControls(h, {
						id: "cloudflare-time-range",
						search,
						defaultPreset: DEFAULT_PRESET,
						window,
						isReloading: model.isReloading,
						isFailed: false,
						onReset: Msg.ClickedResetTimeRange(),
						onReload: Msg.ClickedReload(),
						onPick: (picked) => Msg.PickedTimeRange({ patch: picked }),
						onReject: (maxRangeSeconds) => Msg.RejectedTimeRange({ maxRangeSeconds }),
					}),
					tabs: hasData ? ViewTabs(h, search, scope) : undefined,
				},
				[body],
			),
		)
	},
})

export const CloudflareListPage = CloudflareListPageNoDeps.pipe(
	Component.provide([
		ResolveInfraWindow.layer,
		CloudflareStatus.layer,
		ReadCloudflareUsage.layer,
		ReadCloudflareZones.layer,
		ReadCloudflareZoneSeries.layer,
		ReadCloudflareWorkers.layer,
		ReadCloudflarePlatform.layer,
		LoadChartRuntime.layer,
		ReadThemeColors.layer,
		RefreshCloudflareIngest.layer,
		RefreshCloudflareInfra.layer,
		...appRequestsLayer,
	]),
)
