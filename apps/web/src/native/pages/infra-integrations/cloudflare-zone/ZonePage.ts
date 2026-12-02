// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** `/infra/cloudflare/$zoneName`: one zone's traffic, DNS and security; another zone is another instance. */
import { Component, Subscription } from "@effect/ui"
import * as Chart from "@maple/views/kit/charts/Chart"
import {
	initFilterSections,
	updateFilterSections,
	withRemembered,
} from "@maple/views/kit/filters/FilterSections"
import { HStack } from "@maple/views/kit/Stack"
import { Clock, Duration, Effect, Stream, String as Str } from "effect"
import { AsyncResult } from "effect/reactivity"
import { pollTicks } from "../../../../data/poll"
import { toggleFilterValue } from "../../../../page/infra-integrations/cloudflare/filters"
import { ingestPhaseOf } from "../../../../page/infra-integrations/cloudflare/ingest"
import { nextSort } from "../../../../page/kit/table-sort"
import { PROVIDERS } from "../../../../page/kit/providers"
import { AppRoute, hrefOf } from "../../../../route"
import { platformSource } from "../../../root/shell/source-link"
import { appRequestsLayer, Navigate, ShowToast } from "../../../app-requests"
import { reportBreadcrumbs, reportSource } from "../../../chrome"
import { DashboardPage } from "../../../kit/DashboardPage"
import { rejectedRangeTitle } from "../../../kit/TimeRangePicker"
import { LoadChartRuntime, ReadThemeColors } from "../../../queries/chart-env"
import {
	ReadCloudflareUsage,
	RefreshCloudflareIngest,
	RefreshCloudflareInfra,
} from "../../../queries/cloudflare-infra"
import {
	ReadCloudflareFilteredZones,
	ReadCloudflareTopTraffic,
	ReadCloudflareZoneBreakdown,
	ReadCloudflareZoneDetail,
	ReadCloudflareZoneDns,
	ReadCloudflareZoneFacets,
	ReadCloudflareZoneSecurity,
	RetryCloudflareBreakdown,
	RetryCloudflareTopTraffic,
} from "../../../queries/cloudflare-zone"
import { ResolveInfraWindow } from "../../../queries/infra"
import { CloudflareStatus } from "../../../queries/integrations"
import { initFrame, pickedSearch, resetSearch } from "../../infra/kit/Frame"
import { valueOf } from "../../infra/kit/results"
import {
	CompleteZoneReloadSpin,
	DEFAULT_PRESET,
	ReadZoneFilterSections,
	ZoneDef,
	type ZoneProps,
} from "./def"
import { ZoneMessage as Msg } from "./def"
import { filtersOf, type ZoneSearch } from "./derive"
import { ZoneBody } from "./ZoneBody"

/** The poll while a connection is still settling. */
const INGEST_POLL = Duration.seconds(30)
const INIT_CHART = Chart.init()

/** Infrastructure, Cloudflare, then this zone. */
export const breadcrumbsOf = (zoneName: string) => [
	{ label: "Infrastructure", href: "/infra" },
	{ label: PROVIDERS.cloudflare.name, href: PROVIDERS.cloudflare.infraHref },
	{ label: zoneName },
]

const navigate = (props: ZoneProps, search: ZoneSearch, isReplace = false) =>
	Navigate.make({
		url: hrefOf(AppRoute.InfraCloudflareZone({ zoneName: props.zoneName, search })),
		isReplace,
	})

/** One value in or out of a multi-select filter; `pathContains` is not toggled. */
const toggled = (props: ZoneProps, key: Parameters<typeof Msg.ToggledFilter>[0]["key"], value: string) => {
	if (key === "pathContains") return null
	const next = toggleFilterValue(filtersOf(props.search)[key], value)
	return navigate(props, { ...props.search, [key]: next === undefined ? undefined : [...next] })
}

export const ZonePageNoDeps = ZoneDef.make({
	init: ($) =>
		$.set({
			charts: {},
			tickedMs: null,
			dimension: "path",
			breakdownSearch: "",
			breakdownSort: { key: "requests", dir: "desc" },
			liveQuery: null,
			liveSort: { key: "requests", dir: "desc" },
			areChipsExpanded: false,
			isFilterOpen: false,
			filterSections: initFilterSections(),
			...initFrame(),
		}).run(ReadZoneFilterSections()),
	update: {
		TickedIngestPoll: ($, { nowMs }) =>
			$.evolve({ tickedMs: nowMs }).run(RefreshCloudflareIngest.make({})),
		GotChartMessage: ($, { chartId, message }) =>
			$.evolve({
				charts: {
					...$.model.charts,
					[chartId]: Chart.update($.model.charts[chartId] ?? INIT_CHART, message).model,
				},
			}),
		GotLinkedCursor: ($) => $.model,
		ClickedTab: ($, { tab }) =>
			$.run(navigate($.props, { ...$.props.search, tab: tab === "traffic" ? undefined : tab }, true)),
		ToggledFilter: ($, { key, value }) => {
			const next = toggled($.props, key, value)
			return next === null ? $.model : $.run(next)
		},
		RemovedFilterChip: ($, { key, value }) => {
			const next =
				key === "pathContains"
					? navigate($.props, { ...$.props.search, pathContains: undefined })
					: toggled($.props, key, value)
			return next === null ? $.model : $.run(next)
		},
		ClickedClearFilters: ($) =>
			$.run(
				navigate($.props, {
					startTime: $.props.search.startTime,
					endTime: $.props.search.endTime,
					timePreset: $.props.search.timePreset,
					tab: $.props.search.tab,
				}),
			),
		ClickedExpandChips: ($) => $.evolve({ areChipsExpanded: true }),
		ChangedFilterOpen: ($, { open }) => $.evolve({ isFilterOpen: open }),
		GotFilterSections: ($, { message }) => {
			const next = updateFilterSections($.model.filterSections, message)
			return $.evolve({ filterSections: next.model }).run(...next.commands)
		},
		ReadRememberedSections: ($, { remembered }) =>
			$.evolve({ filterSections: withRemembered($.model.filterSections, remembered) }),
		ClickedDimension: ($, { dimension }) => $.evolve({ dimension, breakdownSearch: "", liveQuery: null }),
		ChangedBreakdownSearch: ($, { value }) => $.evolve({ breakdownSearch: value, liveQuery: null }),
		ClickedSearchLive: ($) => $.evolve({ liveQuery: Str.trim($.model.breakdownSearch) }),
		ClickedLeaveLive: ($) => $.evolve({ liveQuery: null }),
		ClickedBreakdownSort: ($, { key }) =>
			$.evolve({ breakdownSort: nextSort($.model.breakdownSort, key, { stringKeys: ["key"] }) }),
		ClickedLiveSort: ($, { key }) =>
			$.evolve({ liveSort: nextSort($.model.liveSort, key, { stringKeys: ["key"] }) }),
		ClickedRetryBreakdown: ($) => $.run(RetryCloudflareBreakdown.make({})),
		ClickedRetryLiveTraffic: ($) => $.run(RetryCloudflareTopTraffic.make({})),
		ClickedReload: ($) => {
			const refreshVersion = $.model.refreshVersion + 1
			return $.evolve({ refreshVersion, isReloading: true })
				.run(RefreshCloudflareInfra.make({}))
				.run(CompleteZoneReloadSpin.make({ version: refreshVersion }))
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
	subscriptions: ($) => {
		const window = AsyncResult.isSuccess($.queries.window) ? $.queries.window.value : null
		const nowMs = $.model.tickedMs ?? window?.nowMs ?? 0
		const phase = ingestPhaseOf(valueOf($.queries.status), valueOf($.queries.usage), nowMs)
		return [
			Subscription.make(
				"cloudflare-zone-ingest-poll",
				phase !== null && phase.kind !== "live",
				(settling) =>
					settling
						? pollTicks(INGEST_POLL).pipe(
								Stream.mapEffect(() =>
									Effect.map(Clock.currentTimeMillis, (tickMs) =>
										Msg.TickedIngestPoll({ nowMs: tickMs }),
									),
								),
							)
						: Stream.empty,
			),
			reportBreadcrumbs(breadcrumbsOf($.props.zoneName)),
			reportSource(platformSource("cloudflare")),
		]
	},
	view: (h, model) => {
		const parts = ZoneBody(h, { props: h.props, model, queries: h.queries })
		return h.div.class("contents").children(
			DashboardPage(
				h,
				{
					gap: "md",
					titleContent: parts.title,
					actions: HStack(h, { gap: "2", wrap: true }).children(
						parts.tabSwitch,
						parts.timeControls,
					),
					rightPanel: parts.rail,
				},
				[parts.hero, parts.zoneError, parts.body],
			),
		)
	},
})

export const ZonePage = ZonePageNoDeps.pipe(
	Component.provide([
		ResolveInfraWindow.layer,
		CloudflareStatus.layer,
		ReadCloudflareUsage.layer,
		ReadCloudflareZoneDetail.layer,
		ReadCloudflareZoneDns.layer,
		ReadCloudflareZoneSecurity.layer,
		ReadCloudflareZoneFacets.layer,
		ReadCloudflareFilteredZones.layer,
		ReadCloudflareZoneBreakdown.layer,
		ReadCloudflareTopTraffic.layer,
		LoadChartRuntime.layer,
		ReadThemeColors.layer,
		RefreshCloudflareIngest.layer,
		RefreshCloudflareInfra.layer,
		RetryCloudflareBreakdown.layer,
		RetryCloudflareTopTraffic.layer,
		...appRequestsLayer,
	]),
)
