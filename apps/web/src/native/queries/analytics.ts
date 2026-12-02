// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * `/analytics`' reads: the rail's options, the event names, the live count, the overview's summary
 * and series, the AI tab's referrals and crawlers, and the Search tab's Search Console reads, plus
 * the resolved window. Each goes through `ReadCache` under the key the Foldkit page built
 * (`requestKey(org, fn, { data })`). One Query per slot, each with its own tag, so a retry refetches
 * exactly the read that failed.
 */
import { Query } from "@effect/ui"
import {
	SearchConsoleIntegrationStatus,
	SearchConsoleLandingPage,
	SearchConsoleOverview,
	SearchConsolePoint,
	SearchConsoleQueryRow,
} from "@maple/domain/http"
import { LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { getProductEventTraceSamples } from "@maple/web-data/warehouse/product-events"
import {
	getSearchConsoleLandingPages,
	getSearchConsoleOverview,
	getSearchConsoleTimeseries,
	getSearchConsoleTopQueries,
} from "@maple/web-data/warehouse/search-console"
import {
	getWebAnalyticsAiCrawlers,
	getWebAnalyticsAiReferrals,
	getWebAnalyticsBreakdowns,
	getWebAnalyticsEvents,
	getWebAnalyticsLive,
	getWebAnalyticsPages,
	getWebAnalyticsPageviews,
	getWebAnalyticsSummary,
	getWebAnalyticsTimeseries,
	WebAnalyticsFilterFields,
} from "@maple/web-data/warehouse/web-analytics"
import { Clock, Effect, Schema } from "effect"
import { resolveWindow } from "../../data/time-range"
import { MapleInternalApiClient } from "../../platform/api-clients"
import { Breakdowns } from "../kit/AnalyticsFilterRail"
import {
	AiCrawlers,
	AiReferralPoint,
	AnalyticsEvent,
	AnalyticsPage,
	Live,
	PageviewsPoint,
	Summary,
	TimeseriesPoint,
	TraceSample,
} from "../pages/analytics/rows"
import type { ReadCache } from "../../data/read-cache"
import type { WarehouseServices } from "@maple/web-data/warehouse/warehouse-services"
import { cachedRead } from "./define"

/** The page's reads stay this long once nobody shows them. */
const IDLE_TTL_MS = 30_000

/** Every read of the page, by the Foldkit Model's slot name. */
export const AnalyticsSlot = Schema.Literals([
	"breakdowns",
	"events",
	"live",
	"summary",
	"mix",
	"timeseries",
	"pageviews",
	"pages",
	"previousSummary",
	"previousPageviews",
	"aiReferrals",
	"previousAiReferrals",
	"aiCrawlers",
	"traceSamples",
	"searchStatus",
	"searchOverview",
	"searchTimeseries",
	"searchQueries",
	"searchLanding",
])
export type AnalyticsSlot = typeof AnalyticsSlot.Type

/** Each slot's tag: a retry or a poll invalidates its slots, Reload every one but the rail's. */
export const ANALYTICS_TAGS = {
	breakdowns: Query.Tag("analytics/breakdowns"),
	events: Query.Tag("analytics/events"),
	live: Query.Tag("analytics/live"),
	summary: Query.Tag("analytics/summary"),
	mix: Query.Tag("analytics/mix"),
	timeseries: Query.Tag("analytics/timeseries"),
	pageviews: Query.Tag("analytics/pageviews"),
	pages: Query.Tag("analytics/pages"),
	previousSummary: Query.Tag("analytics/previousSummary"),
	previousPageviews: Query.Tag("analytics/previousPageviews"),
	aiReferrals: Query.Tag("analytics/aiReferrals"),
	previousAiReferrals: Query.Tag("analytics/previousAiReferrals"),
	aiCrawlers: Query.Tag("analytics/aiCrawlers"),
	traceSamples: Query.Tag("analytics/traceSamples"),
	searchStatus: Query.Tag("analytics/searchStatus"),
	searchOverview: Query.Tag("analytics/searchOverview"),
	searchTimeseries: Query.Tag("analytics/searchTimeseries"),
	searchQueries: Query.Tag("analytics/searchQueries"),
	searchLanding: Query.Tag("analytics/searchLanding"),
} satisfies Record<AnalyticsSlot, Query.Tag>

// --- the window ---------------------------------------------------------------------------------

export const AnalyticsWindow = Schema.Struct({
	startTime: Schema.String,
	endTime: Schema.String,
	/** The clock when the window resolved: the empty state's "last seen" and Google's today read it. */
	nowMs: Schema.Number,
})
export type AnalyticsWindow = typeof AnalyticsWindow.Type

/** The window the URL's range names; the first read snaps to the minute, a Reload reads up to now. */
export class ResolveAnalyticsWindow extends Query.Service<ResolveAnalyticsWindow>()(
	"maple/ResolveAnalyticsWindow",
	{
		args: {
			startTime: Schema.optional(Schema.String),
			endTime: Schema.optional(Schema.String),
			preset: Schema.String,
			timeZone: Schema.String,
			refreshVersion: Schema.Number,
		},
		success: AnalyticsWindow,
		staleTime: "Infinity",
	},
) {
	static readonly layer = this.toLayer(({ startTime, endTime, preset, timeZone, refreshVersion }) =>
		Effect.map(Clock.currentTimeMillis, (nowMs) => ({
			...resolveWindow({ startTime, endTime, preset, snap: refreshVersion === 0, timeZone }, nowMs),
			nowMs,
		})),
	)
}

// --- the reads ----------------------------------------------------------------------------------

const Org = { orgId: Schema.String }
const Window = { startTime: Schema.String, endTime: Schema.String }
const Filters = WebAnalyticsFilterFields

/** The request's inputs, as the request key spells them: everything but the org. */
const dataOf = <A extends { readonly orgId: string }>({ orgId: _orgId, ...data }: A) => data

const decodeFailure: LoadFailure = toLoadFailure("The response could not be read.")

/** The answer decoded with the slot's schema, as the Foldkit page decoded it. */
const decoded =
	<S extends Schema.Top & { readonly DecodingServices: never }>(schema: S) =>
	<E, R>(read: Effect.Effect<unknown, E, R>): Effect.Effect<S["Type"], LoadFailure, R> =>
		read.pipe(
			Effect.mapError(toLoadFailure),
			Effect.flatMap((value) =>
				Effect.mapError(Schema.decodeUnknownEffect(schema)(value), () => decodeFailure),
			),
		)

/** A slot's read through `ReadCache`, keyed as the Foldkit page keyed it. */
const slotRead =
	<Args extends { readonly orgId: string }>() =>
	<S extends Schema.Top & { readonly DecodingServices: never }, E, R>(
		operation: string,
		schema: S,
		load: (data: Omit<Args, "orgId">) => Effect.Effect<unknown, E, R>,
	) =>
		cachedRead({
			operation,
			idleTtlMs: IDLE_TTL_MS,
			schema,
			orgId: (args: Args) => args.orgId,
			input: (args: Args) => ({ data: dataOf(args) }),
			load: (args: Args) => decoded(schema)(load(dataOf(args))),
		})

export const BreakdownsArgs = Schema.Struct({
	...Org,
	...Window,
	...Filters,
	limitPerDimension: Schema.Number,
})
export type BreakdownsArgs = typeof BreakdownsArgs.Type
export const EventsArgs = Schema.Struct({ ...Org, ...Window, ...Filters, limit: Schema.Number })
export type EventsArgs = typeof EventsArgs.Type
export const LiveArgs = Schema.Struct({ ...Org, ...Filters })
export type LiveArgs = typeof LiveArgs.Type
export const SummaryArgs = Schema.Struct({ ...Org, ...Window, ...Filters })
export type SummaryArgs = typeof SummaryArgs.Type
export const SeriesArgs = Schema.Struct({ ...Org, ...Window, ...Filters, bucketSeconds: Schema.Number })
export type SeriesArgs = typeof SeriesArgs.Type
export const PagesArgs = Schema.Struct({ ...Org, ...Window, ...Filters, limit: Schema.Number })
export type PagesArgs = typeof PagesArgs.Type
export const CrawlersArgs = Schema.Struct({
	...Org,
	...Window,
	host: Schema.optionalKey(Schema.String),
	pagePath: Schema.optionalKey(Schema.String),
	pagesLimit: Schema.Number,
})
export type CrawlersArgs = typeof CrawlersArgs.Type
export const TraceSamplesArgs = Schema.Struct({
	...Org,
	...Window,
	eventName: Schema.String,
	limit: Schema.Number,
})
export type TraceSamplesArgs = typeof TraceSamplesArgs.Type
export const SearchStatusArgs = Schema.Struct(Org)
export type SearchStatusArgs = typeof SearchStatusArgs.Type
const SearchWindowFields = { ...Org, siteUrl: Schema.String, ...Window, completeThrough: Schema.String }
export const SearchWindowArgs = Schema.Struct(SearchWindowFields)
export type SearchWindowArgs = typeof SearchWindowArgs.Type
const SearchOrder = {
	sortBy: Schema.Literals(["clicks", "impressions", "ctr", "position"]),
	sortDir: Schema.Literals(["asc", "desc"]),
	limit: Schema.Number,
}
export const SearchQueriesArgs = Schema.Struct({ ...SearchWindowFields, ...SearchOrder })
export type SearchQueriesArgs = typeof SearchQueriesArgs.Type
export const SearchLandingArgs = Schema.Struct({
	...SearchWindowFields,
	...SearchOrder,
	conversionEvent: Schema.optionalKey(Schema.String),
})
export type SearchLandingArgs = typeof SearchLandingArgs.Type

const Events = Schema.Array(AnalyticsEvent)
const Timeseries = Schema.Array(TimeseriesPoint)
const Pageviews = Schema.Array(PageviewsPoint)
const Pages = Schema.Array(AnalyticsPage)
const Referrals = Schema.Array(AiReferralPoint)
const TraceSamples = Schema.Array(TraceSample)
const SearchPoints = Schema.Array(SearchConsolePoint)
const SearchQueries = Schema.Array(SearchConsoleQueryRow)
const SearchLanding = Schema.Array(SearchConsoleLandingPage)

export const analyticsBreakdownsRead = slotRead<BreakdownsArgs>()(
	"getWebAnalyticsBreakdowns",
	Breakdowns,
	(data) => getWebAnalyticsBreakdowns({ data }),
)
export const analyticsEventsRead = slotRead<EventsArgs>()("getWebAnalyticsEvents", Events, (data) =>
	Effect.map(getWebAnalyticsEvents({ data }), (response) => response.data),
)
const liveRead = slotRead<LiveArgs>()("getWebAnalyticsLive", Live, (data) => getWebAnalyticsLive({ data }))
const summaryRead = slotRead<SummaryArgs>()("getWebAnalyticsSummary", Summary, (data) =>
	getWebAnalyticsSummary({ data }),
)
const timeseriesRead = slotRead<SeriesArgs>()("getWebAnalyticsTimeseries", Timeseries, (data) =>
	Effect.map(getWebAnalyticsTimeseries({ data }), (response) => response.data),
)
const pageviewsRead = slotRead<SeriesArgs>()("getWebAnalyticsPageviews", Pageviews, (data) =>
	Effect.map(getWebAnalyticsPageviews({ data }), (response) => response.data),
)
const pagesRead = slotRead<PagesArgs>()("getWebAnalyticsPages", Pages, (data) =>
	Effect.map(getWebAnalyticsPages({ data }), (response) => response.data),
)
const referralsRead = slotRead<SeriesArgs>()("getWebAnalyticsAiReferrals", Referrals, (data) =>
	Effect.map(getWebAnalyticsAiReferrals({ data }), (response) => response.data),
)
const crawlersRead = slotRead<CrawlersArgs>()("getWebAnalyticsAiCrawlers", AiCrawlers, (data) =>
	getWebAnalyticsAiCrawlers({ data }),
)
const traceSamplesRead = slotRead<TraceSamplesArgs>()("productEventTraceSamples", TraceSamples, (data) =>
	Effect.map(getProductEventTraceSamples({ data }), (response) => response.data),
)
const searchStatusRead = slotRead<SearchStatusArgs>()(
	"searchConsoleStatus",
	SearchConsoleIntegrationStatus,
	() => Effect.flatMap(MapleInternalApiClient, (client) => client.integrations.searchConsoleStatus()),
)
const searchOverviewRead = slotRead<SearchWindowArgs>()(
	"searchConsoleOverview",
	SearchConsoleOverview,
	(data) => getSearchConsoleOverview({ data }),
)
const searchTimeseriesRead = slotRead<SearchWindowArgs>()("searchConsoleTimeseries", SearchPoints, (data) =>
	getSearchConsoleTimeseries({ data }),
)
const searchQueriesRead = slotRead<SearchQueriesArgs>()("searchConsoleTopQueries", SearchQueries, (data) =>
	getSearchConsoleTopQueries({ data }),
)
const searchLandingRead = slotRead<SearchLandingArgs>()("searchConsoleLandingPages", SearchLanding, (data) =>
	getSearchConsoleLandingPages({ data }),
)

const STALE = "30 seconds"

export class GetAnalyticsBreakdowns extends Query.Service<GetAnalyticsBreakdowns>()(
	"maple/GetAnalyticsBreakdowns",
	{
		args: BreakdownsArgs,
		success: Breakdowns,
		error: LoadFailure,
		staleTime: STALE,
		tags: [ANALYTICS_TAGS.breakdowns],
	},
) {
	static readonly layer = this.toLayer<never, ReadCache, WarehouseServices>(analyticsBreakdownsRead.fetcher)
}

export class ListAnalyticsEvents extends Query.Service<ListAnalyticsEvents>()("maple/ListAnalyticsEvents", {
	args: EventsArgs,
	success: Events,
	error: LoadFailure,
	staleTime: STALE,
	tags: [ANALYTICS_TAGS.events],
}) {
	static readonly layer = this.toLayer<never, ReadCache, WarehouseServices>(analyticsEventsRead.fetcher)
}

export class GetAnalyticsLive extends Query.Service<GetAnalyticsLive>()("maple/GetAnalyticsLive", {
	args: LiveArgs,
	success: Live,
	error: LoadFailure,
	staleTime: "15 seconds",
	tags: [ANALYTICS_TAGS.live],
}) {
	static readonly layer = this.toLayer<never, ReadCache, WarehouseServices>(liveRead.fetcher)
}

export class GetAnalyticsSummary extends Query.Service<GetAnalyticsSummary>()("maple/GetAnalyticsSummary", {
	args: SummaryArgs,
	success: Summary,
	error: LoadFailure,
	staleTime: STALE,
	tags: [ANALYTICS_TAGS.summary],
}) {
	static readonly layer = this.toLayer<never, ReadCache, WarehouseServices>(summaryRead.fetcher)
}

/** The bot split over every agent: the summary under `traffic: "all"`. */
export class GetAnalyticsMix extends Query.Service<GetAnalyticsMix>()("maple/GetAnalyticsMix", {
	args: SummaryArgs,
	success: Summary,
	error: LoadFailure,
	staleTime: STALE,
	tags: [ANALYTICS_TAGS.mix],
}) {
	static readonly layer = this.toLayer<never, ReadCache, WarehouseServices>(summaryRead.fetcher)
}

export class GetAnalyticsPreviousSummary extends Query.Service<GetAnalyticsPreviousSummary>()(
	"maple/GetAnalyticsPreviousSummary",
	{
		args: SummaryArgs,
		success: Summary,
		error: LoadFailure,
		staleTime: STALE,
		tags: [ANALYTICS_TAGS.previousSummary],
	},
) {
	static readonly layer = this.toLayer<never, ReadCache, WarehouseServices>(summaryRead.fetcher)
}

export class GetAnalyticsTimeseries extends Query.Service<GetAnalyticsTimeseries>()(
	"maple/GetAnalyticsTimeseries",
	{
		args: SeriesArgs,
		success: Timeseries,
		error: LoadFailure,
		staleTime: STALE,
		tags: [ANALYTICS_TAGS.timeseries],
	},
) {
	static readonly layer = this.toLayer<never, ReadCache, WarehouseServices>(timeseriesRead.fetcher)
}

export class GetAnalyticsPageviews extends Query.Service<GetAnalyticsPageviews>()(
	"maple/GetAnalyticsPageviews",
	{
		args: SeriesArgs,
		success: Pageviews,
		error: LoadFailure,
		staleTime: STALE,
		tags: [ANALYTICS_TAGS.pageviews],
	},
) {
	static readonly layer = this.toLayer<never, ReadCache, WarehouseServices>(pageviewsRead.fetcher)
}

export class GetAnalyticsPreviousPageviews extends Query.Service<GetAnalyticsPreviousPageviews>()(
	"maple/GetAnalyticsPreviousPageviews",
	{
		args: SeriesArgs,
		success: Pageviews,
		error: LoadFailure,
		staleTime: STALE,
		tags: [ANALYTICS_TAGS.previousPageviews],
	},
) {
	static readonly layer = this.toLayer<never, ReadCache, WarehouseServices>(pageviewsRead.fetcher)
}

export class ListAnalyticsPages extends Query.Service<ListAnalyticsPages>()("maple/ListAnalyticsPages", {
	args: PagesArgs,
	success: Pages,
	error: LoadFailure,
	staleTime: STALE,
	tags: [ANALYTICS_TAGS.pages],
}) {
	static readonly layer = this.toLayer<never, ReadCache, WarehouseServices>(pagesRead.fetcher)
}

export class GetAnalyticsAiReferrals extends Query.Service<GetAnalyticsAiReferrals>()(
	"maple/GetAnalyticsAiReferrals",
	{
		args: SeriesArgs,
		success: Referrals,
		error: LoadFailure,
		staleTime: STALE,
		tags: [ANALYTICS_TAGS.aiReferrals],
	},
) {
	static readonly layer = this.toLayer<never, ReadCache, WarehouseServices>(referralsRead.fetcher)
}

export class GetAnalyticsPreviousAiReferrals extends Query.Service<GetAnalyticsPreviousAiReferrals>()(
	"maple/GetAnalyticsPreviousAiReferrals",
	{
		args: SeriesArgs,
		success: Referrals,
		error: LoadFailure,
		staleTime: STALE,
		tags: [ANALYTICS_TAGS.previousAiReferrals],
	},
) {
	static readonly layer = this.toLayer<never, ReadCache, WarehouseServices>(referralsRead.fetcher)
}

export class GetAnalyticsAiCrawlers extends Query.Service<GetAnalyticsAiCrawlers>()(
	"maple/GetAnalyticsAiCrawlers",
	{
		args: CrawlersArgs,
		success: AiCrawlers,
		error: LoadFailure,
		staleTime: STALE,
		tags: [ANALYTICS_TAGS.aiCrawlers],
	},
) {
	static readonly layer = this.toLayer<never, ReadCache, WarehouseServices>(crawlersRead.fetcher)
}

export class ListAnalyticsTraceSamples extends Query.Service<ListAnalyticsTraceSamples>()(
	"maple/ListAnalyticsTraceSamples",
	{
		args: TraceSamplesArgs,
		success: TraceSamples,
		error: LoadFailure,
		staleTime: STALE,
		tags: [ANALYTICS_TAGS.traceSamples],
	},
) {
	static readonly layer = this.toLayer<never, ReadCache, WarehouseServices>(traceSamplesRead.fetcher)
}

export class GetSearchConsoleStatus extends Query.Service<GetSearchConsoleStatus>()(
	"maple/GetSearchConsoleStatus",
	{
		args: SearchStatusArgs,
		success: SearchConsoleIntegrationStatus,
		error: LoadFailure,
		staleTime: STALE,
		tags: [ANALYTICS_TAGS.searchStatus],
	},
) {
	static readonly layer = this.toLayer<never, ReadCache, MapleInternalApiClient>(searchStatusRead.fetcher)
}

export class GetSearchConsoleOverview extends Query.Service<GetSearchConsoleOverview>()(
	"maple/GetSearchConsoleOverview",
	{
		args: SearchWindowArgs,
		success: SearchConsoleOverview,
		error: LoadFailure,
		staleTime: STALE,
		tags: [ANALYTICS_TAGS.searchOverview],
	},
) {
	static readonly layer = this.toLayer<never, ReadCache, WarehouseServices>(searchOverviewRead.fetcher)
}

export class GetSearchConsoleTimeseries extends Query.Service<GetSearchConsoleTimeseries>()(
	"maple/GetSearchConsoleTimeseries",
	{
		args: SearchWindowArgs,
		success: SearchPoints,
		error: LoadFailure,
		staleTime: STALE,
		tags: [ANALYTICS_TAGS.searchTimeseries],
	},
) {
	static readonly layer = this.toLayer<never, ReadCache, WarehouseServices>(searchTimeseriesRead.fetcher)
}

export class ListSearchConsoleQueries extends Query.Service<ListSearchConsoleQueries>()(
	"maple/ListSearchConsoleQueries",
	{
		args: SearchQueriesArgs,
		success: SearchQueries,
		error: LoadFailure,
		staleTime: STALE,
		tags: [ANALYTICS_TAGS.searchQueries],
	},
) {
	static readonly layer = this.toLayer<never, ReadCache, WarehouseServices>(searchQueriesRead.fetcher)
}

export class ListSearchConsoleLanding extends Query.Service<ListSearchConsoleLanding>()(
	"maple/ListSearchConsoleLanding",
	{
		args: SearchLandingArgs,
		success: SearchLanding,
		error: LoadFailure,
		staleTime: STALE,
		tags: [ANALYTICS_TAGS.searchLanding],
	},
) {
	static readonly layer = this.toLayer<never, ReadCache, WarehouseServices>(searchLandingRead.fetcher)
}

/** Every read's layer, for the page's `Component.provide`. */
export const ANALYTICS_READ_LAYERS = [
	ResolveAnalyticsWindow.layer,
	GetAnalyticsBreakdowns.layer,
	ListAnalyticsEvents.layer,
	GetAnalyticsLive.layer,
	GetAnalyticsSummary.layer,
	GetAnalyticsMix.layer,
	GetAnalyticsPreviousSummary.layer,
	GetAnalyticsTimeseries.layer,
	GetAnalyticsPageviews.layer,
	GetAnalyticsPreviousPageviews.layer,
	ListAnalyticsPages.layer,
	GetAnalyticsAiReferrals.layer,
	GetAnalyticsPreviousAiReferrals.layer,
	GetAnalyticsAiCrawlers.layer,
	ListAnalyticsTraceSamples.layer,
	GetSearchConsoleStatus.layer,
	GetSearchConsoleOverview.layer,
	GetSearchConsoleTimeseries.layer,
	ListSearchConsoleQueries.layer,
	ListSearchConsoleLanding.layer,
] as const
