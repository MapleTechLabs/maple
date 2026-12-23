// The reads `/analytics` makes for a search, a window and what it knows so far: the rail's always,
// then the visible tab's. A read left `undefined` is off (its tab is hidden, or it waits on another).
import type { SearchConsoleIntegrationStatus, SearchConsoleSiteStatus } from "@maple/domain/http"
import { completeThrough, pacificToday } from "@maple/domain/search-console"
import { presenceOf, type SignalPresenceData } from "@maple/views/data/signal-presence"
import { chartBucketSeconds } from "@maple/views/lib/infra-chart-units"
import { Array as Arr, Option, Struct } from "effect"
import { type AnalyticsFilters, filtersFromSearch, hasActiveFilters } from "./model/filters"
import { previousWindow } from "./model/previous-window"
import type { AnalyticsSearch } from "../../route/search"
import type {
	AnalyticsWindow,
	BreakdownsArgs,
	CrawlersArgs,
	EventsArgs,
	LiveArgs,
	PagesArgs,
	SearchLandingArgs,
	SearchQueriesArgs,
	SearchStatusArgs,
	SearchWindowArgs,
	SeriesArgs,
	SummaryArgs,
	TraceSamplesArgs,
} from "../../queries/analytics"
import { sparkBucketSeconds } from "./ai-traffic-model"
import type { SearchSort, SearchTable } from "./rows"

export type Search = typeof AnalyticsSearch.Type

const ANALYTICS_TABS = ["overview", "ai", "search"] as const
export type AnalyticsTab = (typeof ANALYTICS_TABS)[number]
export const tabOf = (search: Search): AnalyticsTab =>
	Option.getOrElse(
		Arr.findFirst(ANALYTICS_TABS, (tab) => tab === search.tab),
		(): AnalyticsTab => "overview",
	)

export const filtersOf = (search: Search): AnalyticsFilters => filtersFromSearch({ ...search })

export const PAGES_LIMIT = 100
export const EVENTS_LIMIT = 100
export const BREAKDOWN_LIMIT = 50
export const CRAWLED_PAGES_LIMIT = 50
const TRACE_SAMPLES_LIMIT = 10
export const SEARCH_LIST_LIMIT = 100

/** The overview content mounts unless the org never sent sessions and nothing is filtered. */
export const showsOverviewContent = (search: Search, presence: SignalPresenceData): boolean =>
	!(presenceOf(presence, "sessions").status === "absent" && !hasActiveFilters(filtersOf(search)))

/** The Search tab's property: the one in the URL when it is enabled, else the first enabled. */
export const searchSiteOf = (
	search: Search,
	status: SearchConsoleIntegrationStatus | undefined,
): SearchConsoleSiteStatus | undefined => {
	if (status === undefined || !status.connected || status.revoked) return undefined
	const enabled = Arr.filter(status.sites, (site) => site.enabled)
	return Option.getOrUndefined(
		Option.orElse(
			Arr.findFirst(enabled, (site) => site.siteUrl === search.site),
			() => Arr.head(enabled),
		),
	)
}

/** A table's sort until someone clicks: most clicks first. */
export const searchSortOf = (sorts: Readonly<Record<string, SearchSort>>, table: SearchTable): SearchSort =>
	sorts[table] ?? { key: "clicks", dir: "desc" }

/** A table's sort as the read's order; names have no server order, so those rows stay the most clicked. */
const searchOrderOf = (sorts: Readonly<Record<string, SearchSort>>, table: SearchTable) => {
	const sort = searchSortOf(sorts, table)
	return sort.key === "name"
		? { sortBy: "clicks" as const, sortDir: "desc" as const }
		: { sortBy: sort.key, sortDir: sort.dir }
}

export type Reads = Readonly<{
	breakdowns: BreakdownsArgs
	events: EventsArgs
	live: LiveArgs
	summary?: SummaryArgs | undefined
	mix?: SummaryArgs | undefined
	timeseries?: SeriesArgs | undefined
	pageviews?: SeriesArgs | undefined
	pages?: PagesArgs | undefined
	previousSummary?: SummaryArgs | undefined
	previousPageviews?: SeriesArgs | undefined
	traceSamples?: TraceSamplesArgs | undefined
	aiReferrals?: SeriesArgs | undefined
	previousAiReferrals?: SeriesArgs | undefined
	aiCrawlers?: CrawlersArgs | undefined
	searchStatus?: SearchStatusArgs | undefined
	searchOverview?: SearchWindowArgs | undefined
	searchTimeseries?: SearchWindowArgs | undefined
	searchQueries?: SearchQueriesArgs | undefined
	searchLanding?: SearchLandingArgs | undefined
}>

export type ReadsInput = Readonly<{
	search: Search
	window: AnalyticsWindow
	orgId: string
	presence: SignalPresenceData
	/** The Search Console status, once read: the Search tab's reads wait for its property. */
	status: SearchConsoleIntegrationStatus | undefined
	searchSorts: Readonly<Record<string, SearchSort>>
}>

export const readsOf = ({ search, window, orgId, presence, status, searchSorts }: ReadsInput): Reads => {
	const filters = filtersOf(search)
	const { startTime, endTime } = window
	const tab = tabOf(search)
	const rail: Reads = {
		breakdowns: { orgId, startTime, endTime, limitPerDimension: BREAKDOWN_LIMIT, ...filters },
		events: { orgId, startTime, endTime, limit: EVENTS_LIMIT, ...filters },
		live: { orgId, ...filters },
	}
	const bucketSeconds = chartBucketSeconds(startTime, endTime)
	const previous = previousWindow(startTime, endTime)
	const showsOverview = tab === "overview" && showsOverviewContent(search, presence)
	const overview: Partial<Reads> = showsOverview
		? {
				summary: { orgId, startTime, endTime, ...filters },
				mix: { orgId, startTime, endTime, ...filters, traffic: "all" },
				timeseries: { orgId, startTime, endTime, ...filters, bucketSeconds },
				pageviews: { orgId, startTime, endTime, ...filters, bucketSeconds },
				pages: { orgId, startTime, endTime, ...filters, limit: PAGES_LIMIT },
				previousSummary: { orgId, ...previous, ...filters },
				previousPageviews: { orgId, ...previous, ...filters, bucketSeconds },
				traceSamples: Option.getOrUndefined(
					Option.map(Option.fromUndefinedOr(filters.eventName), (eventName) => ({
						orgId,
						eventName,
						startTime,
						endTime,
						limit: TRACE_SAMPLES_LIMIT,
					})),
				),
				searchStatus: { orgId },
			}
		: {}
	const aiBucket = sparkBucketSeconds(startTime, endTime)
	const ai: Partial<Reads> =
		tab === "ai"
			? {
					aiReferrals: { orgId, startTime, endTime, bucketSeconds: aiBucket, ...filters },
					previousAiReferrals: { orgId, ...previous, bucketSeconds: aiBucket, ...filters },
					// Picked, not assigned: an unset filter stays out of the body.
					aiCrawlers: {
						orgId,
						startTime,
						endTime,
						...Struct.pick(filters, ["host", "pagePath"]),
						pagesLimit: CRAWLED_PAGES_LIMIT,
					},
					summary: { orgId, startTime, endTime, ...filters },
				}
			: {}
	const base: Reads = { ...rail, ...overview, ...ai }
	return tab === "search" ? { ...base, ...searchReads(search, window, orgId, status, searchSorts) } : base
}

/** The Search tab: status first; the reads once a property has finished its first import. */
const searchReads = (
	search: Search,
	window: AnalyticsWindow,
	orgId: string,
	status: SearchConsoleIntegrationStatus | undefined,
	sorts: Readonly<Record<string, SearchSort>>,
): Partial<Reads> => {
	const site = searchSiteOf(search, status)
	if (site === undefined || site.watermarkDate === null) return { searchStatus: { orgId } }
	// Windows end at the last complete day, so today's partial numbers never count or compare.
	const base: SearchWindowArgs = {
		orgId,
		siteUrl: site.siteUrl,
		startTime: window.startTime,
		endTime: window.endTime,
		completeThrough: completeThrough(site.watermarkDate, pacificToday(window.nowMs)),
	}
	const eventName = filtersOf(search).eventName
	// The page's event filter, when set, is what the Pages table counts as a conversion.
	const pagesBase = { ...base, ...searchOrderOf(sorts, "pages"), limit: SEARCH_LIST_LIMIT }
	return {
		searchStatus: { orgId },
		searchOverview: base,
		searchTimeseries: base,
		searchQueries: { ...base, ...searchOrderOf(sorts, "queries"), limit: SEARCH_LIST_LIMIT },
		searchLanding: eventName === undefined ? pagesBase : { ...pagesBase, conversionEvent: eventName },
	}
}
