// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The zone page's parts from its props, Model and reads: header, controls, rail and the active tab. */
import type { Html } from "@effect/ui/html"
import type { ThemeColors } from "@maple/views/charts/theme-colors"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { AsyncResult } from "effect/reactivity"
import type {
	Status,
	TopTraffic,
	Usage,
	ZoneBreakdown,
	ZoneDetail,
	ZoneDns,
	ZoneFacets,
	ZoneRow,
	ZoneSecurity,
} from "../../../../page/infra-integrations/cloudflare/data"
import { ingestPhaseOf } from "../../../../page/infra-integrations/cloudflare/ingest"
import type { InfraWindow } from "../../../queries/infra"
import { FrameControls } from "../../infra/kit/Frame"
import { failureOf, valueOf } from "../../infra/kit/results"
import { BreakdownPanel, type Read } from "./Breakdown"
import { DEFAULT_PRESET, ZoneMessage as Msg, type ZoneModel, type ZoneProps } from "./def"
import {
	dnsSummaryOf,
	filtersOf,
	firewallEventsOf,
	sectionOf,
	serviceNameOf,
	severityOf,
	tabsOf,
	zoneAccountOf,
	zoneRowOf,
} from "./derive"
import { FilterChips, type FilterInputs, FilterPopover } from "./Filters"
import { ZoneRail } from "./Rail"
import { DnsSection, type SectionContext, SecuritySection } from "./Sections"
import { ZoneSignals } from "./Strips"
import { Header, Traffic, TrafficLoading, ZoneErrorBanner } from "./view"

type Result<A> = AsyncResult.AsyncResult<A, LoadFailure>

export type ZoneQueries = Readonly<{
	window: AsyncResult.AsyncResult<InfraWindow, unknown>
	status: Result<Status>
	usage: Result<Usage>
	detail: Result<ZoneDetail>
	dns: Result<ZoneDns>
	security: Result<ZoneSecurity>
	facets: Result<ZoneFacets>
	zones: Result<ReadonlyArray<ZoneRow>>
	breakdown: Result<ZoneBreakdown>
	liveTraffic: Result<TopTraffic>
	chartRuntime: AsyncResult.AsyncResult<unknown, unknown>
	themeColors: AsyncResult.AsyncResult<ThemeColors, unknown>
}>

const readOf = <A>(result: Result<A>): Read<A> => ({
	value: valueOf(result),
	isWaiting: AsyncResult.isSuccess(result) && result.waiting,
	failure: failureOf(result),
})

export type ZoneBodyInputs = Readonly<{ props: ZoneProps; model: ZoneModel; queries: ZoneQueries }>

export const ZoneBody = (h: Html.H<Msg>, { props, model, queries }: ZoneBodyInputs) => {
	const timeZone = props.context.timeZone
	const window = AsyncResult.isSuccess(queries.window) ? queries.window.value : null
	const filters = filtersOf(props.search)
	const status = valueOf(queries.status)
	const detail = readOf(queries.detail)
	const dns = readOf(queries.dns)
	const security = readOf(queries.security)
	const zoneRow = zoneRowOf(props.zoneName, valueOf(queries.zones))
	const account = zoneAccountOf(props.zoneName, status)
	const section = sectionOf(props.search, dns.value, security.value)
	const theme = AsyncResult.isSuccess(queries.chartRuntime) ? valueOf(queries.themeColors) : null
	const onChart = (chartId: string, message: Parameters<typeof Msg.GotChartMessage>[0]["message"]) =>
		Msg.GotChartMessage({ chartId, message })
	const filterInputs: FilterInputs<Msg> = {
		filters,
		facets: readOf(queries.facets),
		// Only the traffic tab draws the detail read's error panel; elsewhere the rail must explain it.
		mainFailure: section === "traffic" ? detail.failure : null,
		isOpen: model.isFilterOpen,
		sections: model.filterSections,
		isChipsExpanded: model.areChipsExpanded,
		toSectionsMessage: (message) => Msg.GotFilterSections({ message }),
		onOpen: (open) => Msg.ChangedFilterOpen({ open }),
		onToggle: (key, value) => Msg.ToggledFilter({ key, value }),
		onRemove: (key, value) => Msg.RemovedFilterChip({ key, value }),
		onClear: Msg.ClickedClearFilters(),
		onExpand: Msg.ClickedExpandChips(),
	}
	const header = Header(h, {
		zoneName: props.zoneName,
		tab: props.search.tab ?? "traffic",
		tabs: tabsOf(dns.value, security.value),
		severity: severityOf(detail.value),
		account,
		chips: FilterChips(h, filterInputs),
		filterButton: FilterPopover(h, filterInputs),
		onTab: (tab) => Msg.ClickedTab({ tab }),
	})
	const body = (ready: ThemeColors) => {
		const ctx: SectionContext<Msg> = { filters, theme: ready, timeZone, charts: model.charts, onChart }
		switch (section) {
			case "dns":
				return dns.value === null ? null : DnsSection(h, dns.value, dns.isWaiting, ctx)
			case "security":
				return security.value === null
					? null
					: SecuritySection(h, security.value, security.isWaiting, ctx)
			case "traffic":
				return Traffic(h, {
					detail: detail.value,
					isWaiting: detail.isWaiting,
					failure: detail.failure,
					phase: ingestPhaseOf(
						status,
						valueOf(queries.usage),
						model.tickedMs ?? window?.nowMs ?? 0,
					),
					signals: (loaded, isWaiting) =>
						ZoneSignals(h, {
							detail: loaded,
							zoneRow,
							isWaiting,
							theme: ready,
							timeZone,
							charts: model.charts,
							onChart,
							onLinkedCursor: (message) => Msg.GotLinkedCursor({ message }),
						}),
					breakdown: BreakdownPanel(h, {
						dimension: model.dimension,
						search: model.breakdownSearch,
						sort: model.breakdownSort,
						liveQuery: model.liveQuery,
						liveSort: model.liveSort,
						breakdown: readOf(queries.breakdown),
						liveTraffic: readOf(queries.liveTraffic),
						filters,
						startTime: window?.window.startTime ?? "",
						timeZone,
						messages: {
							onDimension: (dimension) => Msg.ClickedDimension({ dimension }),
							onSearch: (value) => Msg.ChangedBreakdownSearch({ value }),
							onSearchLive: Msg.ClickedSearchLive(),
							onLeaveLive: Msg.ClickedLeaveLive(),
							onSort: (key) => Msg.ClickedBreakdownSort({ key }),
							onLiveSort: (key) => Msg.ClickedLiveSort({ key }),
							onToggle: (dimension, value) =>
								Msg.ToggledFilter({ key: dimension.filterKey, value }),
							onRetry: Msg.ClickedRetryBreakdown(),
							onRetryLive: Msg.ClickedRetryLiveTraffic(),
						},
					}),
				})
		}
	}
	return {
		title: header.title,
		hero: header.body,
		tabSwitch: header.tabSwitch,
		timeControls: FrameControls(h, {
			id: "cloudflare-zone-time-range",
			search: props.search,
			defaultPreset: DEFAULT_PRESET,
			window,
			isReloading: model.isReloading,
			isFailed: false,
			onReset: Msg.ClickedResetTimeRange(),
			onReload: Msg.ClickedReload(),
			onPick: (patch) => Msg.PickedTimeRange({ patch }),
			onReject: (maxRangeSeconds) => Msg.RejectedTimeRange({ maxRangeSeconds }),
		}),
		zoneError:
			account === null || account.zoneError === null || account.zoneError === ""
				? null
				: ZoneErrorBanner(h, account.zoneError),
		body: theme === null ? TrafficLoading(h) : body(theme),
		rail: ZoneRail(h, {
			serviceName: serviceNameOf(props.zoneName),
			accountName: account?.name ?? null,
			zoneRow,
			dns: dnsSummaryOf(dns.value),
			firewallEvents: firewallEventsOf(security.value),
			onTab: (tab) => Msg.ClickedTab({ tab }),
		}),
	}
}
