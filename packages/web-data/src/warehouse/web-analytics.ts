// One filter schema shared by all six queries, so the /analytics route builds a
// single filter object and every panel narrows identically. See
// packages/query-engine/src/ch/queries/web-analytics.ts for why the page reads
// two tables and what each half covers.

import { Number as Num, Effect, Schema } from "effect"
import {
	WebAnalyticsAiCrawlersRequest,
	WebAnalyticsAiReferralsRequest,
	WebAnalyticsBreakdownsRequest,
	WebAnalyticsEventsRequest,
	WebAnalyticsLiveRequest,
	WebAnalyticsPagesRequest,
	WebAnalyticsPageviewsRequest,
	WebAnalyticsSummaryRequest,
	WebAnalyticsTimeseriesRequest,
} from "@maple/domain/http"
import type { AiContentFormat } from "@maple/domain/ai-traffic"
import { MapleInternalHttp } from "./warehouse-services"
import { WarehouseDateTimeString, decodeInput, runWarehouseQuery } from "./effect-utils"

export const WebAnalyticsFilterFields = {
	host: Schema.optional(Schema.String),
	pagePath: Schema.optional(Schema.String),
	referrerHost: Schema.optional(Schema.String),
	country: Schema.optional(Schema.String),
	deviceType: Schema.optional(Schema.String),
	browserName: Schema.optional(Schema.String),
	osName: Schema.optional(Schema.String),
	language: Schema.optional(Schema.String),
	utmSource: Schema.optional(Schema.String),
	utmMedium: Schema.optional(Schema.String),
	utmCampaign: Schema.optional(Schema.String),
	visitorType: Schema.optional(Schema.Literals(["new", "returning"])),
	traffic: Schema.optional(Schema.Literals(["all", "humans", "bots"])),
	eventName: Schema.optional(Schema.String),
} as const

export const TimeWindowFields = {
	startTime: WarehouseDateTimeString,
	endTime: WarehouseDateTimeString,
} as const

const PositiveInt = Schema.Int.check(Schema.isGreaterThan(0))

const WebAnalyticsSummaryInputSchema = Schema.Struct({
	...TimeWindowFields,
	...WebAnalyticsFilterFields,
})

// No time window: the server resolves "now" per request so the counter cannot
// freeze at the moment the page mounted. Filters only, which also keeps the
// atom key stable across polls.
const WebAnalyticsLiveInputSchema = Schema.Struct({
	...WebAnalyticsFilterFields,
})

const WebAnalyticsTimeseriesInputSchema = Schema.Struct({
	...TimeWindowFields,
	...WebAnalyticsFilterFields,
	bucketSeconds: Schema.optional(PositiveInt),
})

const WebAnalyticsPagesInputSchema = Schema.Struct({
	...TimeWindowFields,
	...WebAnalyticsFilterFields,
	limit: Schema.optional(PositiveInt),
})

const WebAnalyticsEventsInputSchema = Schema.Struct({
	...TimeWindowFields,
	...WebAnalyticsFilterFields,
	limit: Schema.optional(PositiveInt),
})

const WebAnalyticsBreakdownsInputSchema = Schema.Struct({
	...TimeWindowFields,
	...WebAnalyticsFilterFields,
	limitPerDimension: Schema.optional(PositiveInt),
})

const WebAnalyticsAiReferralsInputSchema = Schema.Struct({
	...TimeWindowFields,
	...WebAnalyticsFilterFields,
	bucketSeconds: Schema.optional(PositiveInt),
})

// Crawls carry no visitor dimensions, so only the two URL filters reach them.
const WebAnalyticsAiCrawlersInputSchema = Schema.Struct({
	...TimeWindowFields,
	host: Schema.optional(Schema.String),
	pagePath: Schema.optional(Schema.String),
	pagesLimit: Schema.optional(PositiveInt),
})

export type GetWebAnalyticsAiReferralsInput = (typeof WebAnalyticsAiReferralsInputSchema)["Encoded"]
export type GetWebAnalyticsAiCrawlersInput = (typeof WebAnalyticsAiCrawlersInputSchema)["Encoded"]
export type GetWebAnalyticsSummaryInput = (typeof WebAnalyticsSummaryInputSchema)["Encoded"]
export type GetWebAnalyticsLiveInput = (typeof WebAnalyticsLiveInputSchema)["Encoded"]
export type GetWebAnalyticsTimeseriesInput = (typeof WebAnalyticsTimeseriesInputSchema)["Encoded"]
export type GetWebAnalyticsPagesInput = (typeof WebAnalyticsPagesInputSchema)["Encoded"]
export type GetWebAnalyticsEventsInput = (typeof WebAnalyticsEventsInputSchema)["Encoded"]
export type GetWebAnalyticsBreakdownsInput = (typeof WebAnalyticsBreakdownsInputSchema)["Encoded"]

export interface WebAnalyticsSummary {
	visitors: number
	sessions: number
	newSessions: number
	bouncedSessions: number
	identifiedSessions: number
	/** Cookieless sessions: neither new nor returning. */
	unknownHistorySessions: number
	avgDurationMs: number
	/** Sessions from crawlers, headless browsers and other non-human agents. */
	botSessions: number
	/**
	 * `botSessions / sessions`, 0–1, or `null` when the `traffic` filter has
	 * already partitioned the window — under `humans` or `bots` the ratio is a
	 * tautology (0 or 1), and reporting it as a share would read as a finding.
	 */
	botShare: number | null
	/**
	 * Share of sessions whose SDK build posts the analytics block, i.e. the share
	 * of traffic every visitor-level number on the page actually describes. The
	 * page surfaces it rather than presenting a partial count as the whole.
	 */
	coverage: number
	/**
	 * Bounces over **identified** sessions, 0–1. Not over all sessions: page views
	 * are part of the analytics block, so sessions without it report zero of them
	 * and would every one count as a bounce. `null` when nothing reports page
	 * views — the honest answer there is "unknown", not 0% and not 100%.
	 */
	bounceRate: number | null
}

/** Who is on the site right now, and over what window that was measured. */
export interface WebAnalyticsLive {
	visitors: number
	sessions: number
	windowSeconds: number
}

export interface WebAnalyticsTimeseriesPoint {
	bucket: string
	visitors: number
	sessions: number
	newSessions: number
	/**
	 * Bounces within `identifiedSessions` for this bucket. The bucket's bounce
	 * rate is `bouncedSessions / identifiedSessions` — dividing by `sessions`
	 * counts every session from an SDK build without the analytics block as a
	 * bounce, which is the bug the summary query's doc comment records.
	 */
	bouncedSessions: number
	identifiedSessions: number
	/** Cookieless sessions: neither new nor returning. */
	unknownHistorySessions: number
	avgDurationMs: number
}

export interface WebAnalyticsPageviewsPoint {
	bucket: string
	pageViews: number
	sessions: number
}

export interface WebAnalyticsPage {
	host: string
	pagePath: string
	pageViews: number
	sessions: number
}

/** One `track()` event name, with firings and the distinct sessions that fired it. */
export interface WebAnalyticsEvent {
	name: string
	events: number
	sessions: number
}

interface WebAnalyticsFacetRow {
	name: string
	count: number
}

export interface WebAnalyticsBreakdowns {
	referrerHosts: ReadonlyArray<WebAnalyticsFacetRow>
	countries: ReadonlyArray<WebAnalyticsFacetRow>
	deviceTypes: ReadonlyArray<WebAnalyticsFacetRow>
	browsers: ReadonlyArray<WebAnalyticsFacetRow>
	operatingSystems: ReadonlyArray<WebAnalyticsFacetRow>
	languages: ReadonlyArray<WebAnalyticsFacetRow>
	utmSources: ReadonlyArray<WebAnalyticsFacetRow>
	utmMediums: ReadonlyArray<WebAnalyticsFacetRow>
	utmCampaigns: ReadonlyArray<WebAnalyticsFacetRow>
	entryPaths: ReadonlyArray<WebAnalyticsFacetRow>
	exitPaths: ReadonlyArray<WebAnalyticsFacetRow>
	hosts: ReadonlyArray<WebAnalyticsFacetRow>
}

const ratio = (numerator: number, denominator: number): number =>
	denominator > 0 ? Num.divideUnsafe(numerator, denominator) : 0

export function getWebAnalyticsSummary({ data }: { data: GetWebAnalyticsSummaryInput }) {
	return getWebAnalyticsSummaryEffect({ data })
}

const getWebAnalyticsSummaryEffect = Effect.fn("QueryEngine.getWebAnalyticsSummary")(function* ({
	data,
}: {
	data: GetWebAnalyticsSummaryInput
}) {
	const input = yield* decodeInput(WebAnalyticsSummaryInputSchema, data, "getWebAnalyticsSummary")

	const result = yield* runWarehouseQuery("webAnalyticsSummary", () =>
		Effect.gen(function* () {
			const client = yield* MapleInternalHttp
			return yield* client.queryEngine.webAnalyticsSummary({
				payload: new WebAnalyticsSummaryRequest(input),
			})
		}),
	)

	const row = result.data
	const partitioned = input.traffic === "humans" || input.traffic === "bots"
	return {
		...row,
		coverage: ratio(row.identifiedSessions, row.sessions),
		bounceRate:
			row.identifiedSessions > 0 ? Num.divideUnsafe(row.bouncedSessions, row.identifiedSessions) : null,
		botShare: partitioned ? null : ratio(row.botSessions, row.sessions),
	} satisfies WebAnalyticsSummary
})

export function getWebAnalyticsLive({ data }: { data: GetWebAnalyticsLiveInput }) {
	return getWebAnalyticsLiveEffect({ data })
}

const getWebAnalyticsLiveEffect = Effect.fn("QueryEngine.getWebAnalyticsLive")(function* ({
	data,
}: {
	data: GetWebAnalyticsLiveInput
}) {
	const input = yield* decodeInput(WebAnalyticsLiveInputSchema, data, "getWebAnalyticsLive")

	const result = yield* runWarehouseQuery("webAnalyticsLive", () =>
		Effect.gen(function* () {
			const client = yield* MapleInternalHttp
			return yield* client.queryEngine.webAnalyticsLive({
				payload: new WebAnalyticsLiveRequest(input),
			})
		}),
	)

	return result.data satisfies WebAnalyticsLive
})

export function getWebAnalyticsTimeseries({ data }: { data: GetWebAnalyticsTimeseriesInput }) {
	return getWebAnalyticsTimeseriesEffect({ data })
}

const getWebAnalyticsTimeseriesEffect = Effect.fn("QueryEngine.getWebAnalyticsTimeseries")(function* ({
	data,
}: {
	data: GetWebAnalyticsTimeseriesInput
}) {
	const input = yield* decodeInput(WebAnalyticsTimeseriesInputSchema, data, "getWebAnalyticsTimeseries")

	const result = yield* runWarehouseQuery("webAnalyticsTimeseries", () =>
		Effect.gen(function* () {
			const client = yield* MapleInternalHttp
			return yield* client.queryEngine.webAnalyticsTimeseries({
				payload: new WebAnalyticsTimeseriesRequest(input),
			})
		}),
	)

	return { data: result.data satisfies ReadonlyArray<WebAnalyticsTimeseriesPoint> }
})

export function getWebAnalyticsPageviews({ data }: { data: GetWebAnalyticsTimeseriesInput }) {
	return getWebAnalyticsPageviewsEffect({ data })
}

const getWebAnalyticsPageviewsEffect = Effect.fn("QueryEngine.getWebAnalyticsPageviews")(function* ({
	data,
}: {
	data: GetWebAnalyticsTimeseriesInput
}) {
	const input = yield* decodeInput(WebAnalyticsTimeseriesInputSchema, data, "getWebAnalyticsPageviews")

	const result = yield* runWarehouseQuery("webAnalyticsPageviews", () =>
		Effect.gen(function* () {
			const client = yield* MapleInternalHttp
			return yield* client.queryEngine.webAnalyticsPageviews({
				payload: new WebAnalyticsPageviewsRequest(input),
			})
		}),
	)

	return { data: result.data satisfies ReadonlyArray<WebAnalyticsPageviewsPoint> }
})

export function getWebAnalyticsPages({ data }: { data: GetWebAnalyticsPagesInput }) {
	return getWebAnalyticsPagesEffect({ data })
}

const getWebAnalyticsPagesEffect = Effect.fn("QueryEngine.getWebAnalyticsPages")(function* ({
	data,
}: {
	data: GetWebAnalyticsPagesInput
}) {
	const input = yield* decodeInput(WebAnalyticsPagesInputSchema, data, "getWebAnalyticsPages")

	const result = yield* runWarehouseQuery("webAnalyticsPages", () =>
		Effect.gen(function* () {
			const client = yield* MapleInternalHttp
			return yield* client.queryEngine.webAnalyticsPages({
				payload: new WebAnalyticsPagesRequest(input),
			})
		}),
	)

	return { data: result.data satisfies ReadonlyArray<WebAnalyticsPage> }
})

export function getWebAnalyticsEvents({ data }: { data: GetWebAnalyticsEventsInput }) {
	return getWebAnalyticsEventsEffect({ data })
}

const getWebAnalyticsEventsEffect = Effect.fn("QueryEngine.getWebAnalyticsEvents")(function* ({
	data,
}: {
	data: GetWebAnalyticsEventsInput
}) {
	const input = yield* decodeInput(WebAnalyticsEventsInputSchema, data, "getWebAnalyticsEvents")

	const result = yield* runWarehouseQuery("webAnalyticsEvents", () =>
		Effect.gen(function* () {
			const client = yield* MapleInternalHttp
			return yield* client.queryEngine.webAnalyticsEvents({
				payload: new WebAnalyticsEventsRequest(input),
			})
		}),
	)

	return { data: result.data satisfies ReadonlyArray<WebAnalyticsEvent> }
})

export function getWebAnalyticsBreakdowns({ data }: { data: GetWebAnalyticsBreakdownsInput }) {
	return getWebAnalyticsBreakdownsEffect({ data })
}

const getWebAnalyticsBreakdownsEffect = Effect.fn("QueryEngine.getWebAnalyticsBreakdowns")(function* ({
	data,
}: {
	data: GetWebAnalyticsBreakdownsInput
}) {
	const input = yield* decodeInput(WebAnalyticsBreakdownsInputSchema, data, "getWebAnalyticsBreakdowns")

	const result = yield* runWarehouseQuery("webAnalyticsBreakdowns", () =>
		Effect.gen(function* () {
			const client = yield* MapleInternalHttp
			return yield* client.queryEngine.webAnalyticsBreakdowns({
				payload: new WebAnalyticsBreakdownsRequest(input),
			})
		}),
	)

	return result.data satisfies WebAnalyticsBreakdowns
})

/** Sessions an AI product sent in one bucket. `product` is an `AI_PRODUCTS` id. */
export interface WebAnalyticsAiReferralPoint {
	bucket: string
	product: string
	sessions: number
}

export interface WebAnalyticsAiCrawler {
	/** An `AI_CRAWLERS` name. */
	crawler: string
	requests: number
	failedRequests: number
	/** Distinct pages the site served (status below 400). */
	pages: number
	lastSeen: string
}

export interface WebAnalyticsAiCrawlerFormat {
	format: AiContentFormat
	requests: number
	failedRequests: number
	pages: number
	crawlers: ReadonlyArray<string>
}

export interface WebAnalyticsAiCrawledPage {
	host: string
	path: string
	requests: number
	crawlers: ReadonlyArray<string>
	lastSeen: string
}

export interface WebAnalyticsAiCrawlers {
	crawlers: ReadonlyArray<WebAnalyticsAiCrawler>
	formats: ReadonlyArray<WebAnalyticsAiCrawlerFormat>
	pages: ReadonlyArray<WebAnalyticsAiCrawledPage>
}

export function getWebAnalyticsAiReferrals({ data }: { data: GetWebAnalyticsAiReferralsInput }) {
	return getWebAnalyticsAiReferralsEffect({ data })
}

const getWebAnalyticsAiReferralsEffect = Effect.fn("QueryEngine.getWebAnalyticsAiReferrals")(function* ({
	data,
}: {
	data: GetWebAnalyticsAiReferralsInput
}) {
	const input = yield* decodeInput(WebAnalyticsAiReferralsInputSchema, data, "getWebAnalyticsAiReferrals")

	const result = yield* runWarehouseQuery("webAnalyticsAiReferrals", () =>
		Effect.gen(function* () {
			const client = yield* MapleInternalHttp
			return yield* client.queryEngine.webAnalyticsAiReferrals({
				payload: new WebAnalyticsAiReferralsRequest(input),
			})
		}),
	)

	return { data: result.data satisfies ReadonlyArray<WebAnalyticsAiReferralPoint> }
})

export function getWebAnalyticsAiCrawlers({ data }: { data: GetWebAnalyticsAiCrawlersInput }) {
	return getWebAnalyticsAiCrawlersEffect({ data })
}

const getWebAnalyticsAiCrawlersEffect = Effect.fn("QueryEngine.getWebAnalyticsAiCrawlers")(function* ({
	data,
}: {
	data: GetWebAnalyticsAiCrawlersInput
}) {
	const input = yield* decodeInput(WebAnalyticsAiCrawlersInputSchema, data, "getWebAnalyticsAiCrawlers")

	const result = yield* runWarehouseQuery("webAnalyticsAiCrawlers", () =>
		Effect.gen(function* () {
			const client = yield* MapleInternalHttp
			return yield* client.queryEngine.webAnalyticsAiCrawlers({
				payload: new WebAnalyticsAiCrawlersRequest(input),
			})
		}),
	)

	return result.data satisfies WebAnalyticsAiCrawlers
})
