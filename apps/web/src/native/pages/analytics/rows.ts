// The web analytics page's rows: each read's answer, as the Foldkit page decoded it.
import { Schema } from "effect"
import { SortDir } from "../../../page/kit/table-sort"

export const AnalyticsEvent = Schema.Struct({
	name: Schema.String,
	events: Schema.Number,
	sessions: Schema.Number,
})

export const Summary = Schema.Struct({
	visitors: Schema.Number,
	sessions: Schema.Number,
	newSessions: Schema.Number,
	bouncedSessions: Schema.Number,
	identifiedSessions: Schema.Number,
	unknownHistorySessions: Schema.Number,
	avgDurationMs: Schema.Number,
	botSessions: Schema.Number,
	botShare: Schema.NullOr(Schema.Number),
	coverage: Schema.Number,
	bounceRate: Schema.NullOr(Schema.Number),
})
export type Summary = typeof Summary.Type

export const Live = Schema.Struct({
	visitors: Schema.Number,
	sessions: Schema.Number,
	windowSeconds: Schema.Number,
})

export const TimeseriesPoint = Schema.Struct({
	bucket: Schema.String,
	visitors: Schema.Number,
	sessions: Schema.Number,
	newSessions: Schema.Number,
	bouncedSessions: Schema.Number,
	identifiedSessions: Schema.Number,
	unknownHistorySessions: Schema.Number,
	avgDurationMs: Schema.Number,
})

export const PageviewsPoint = Schema.Struct({
	bucket: Schema.String,
	pageViews: Schema.Number,
	sessions: Schema.Number,
})

export const AnalyticsPage = Schema.Struct({
	host: Schema.String,
	pagePath: Schema.String,
	pageViews: Schema.Number,
	sessions: Schema.Number,
})

export const AiReferralPoint = Schema.Struct({
	bucket: Schema.String,
	product: Schema.String,
	sessions: Schema.Number,
})

export const AiCrawlers = Schema.Struct({
	crawlers: Schema.Array(
		Schema.Struct({
			crawler: Schema.String,
			requests: Schema.Number,
			failedRequests: Schema.Number,
			pages: Schema.Number,
			lastSeen: Schema.String,
		}),
	),
	formats: Schema.Array(
		Schema.Struct({
			format: Schema.Literals(["markdown", "llms", "html", "other"]),
			requests: Schema.Number,
			failedRequests: Schema.Number,
			pages: Schema.Number,
			crawlers: Schema.Array(Schema.String),
		}),
	),
	pages: Schema.Array(
		Schema.Struct({
			host: Schema.String,
			path: Schema.String,
			requests: Schema.Number,
			crawlers: Schema.Array(Schema.String),
			lastSeen: Schema.String,
		}),
	),
})
export type AiCrawlers = typeof AiCrawlers.Type

export const TraceSample = Schema.Struct({
	traceId: Schema.String,
	spanId: Schema.String,
	timestamp: Schema.String,
	serviceName: Schema.String,
	userId: Schema.String,
	visitorId: Schema.String,
})

export const SearchSortKey = Schema.Literals(["name", "clicks", "impressions", "ctr", "position"])
export type SearchSortKey = typeof SearchSortKey.Type
export const SearchSort = Schema.Struct({ key: SearchSortKey, dir: SortDir })
export type SearchSort = typeof SearchSort.Type
/** The Search tab's two tables. */
export const SearchTable = Schema.Literals(["queries", "pages"])
export type SearchTable = typeof SearchTable.Type

/** One breakdown card's own state: the picked tab (else the first populated), filter, sort. */
export const PanelState = Schema.Struct({
	pickedTab: Schema.NullOr(Schema.Number),
	query: Schema.String,
	sortKey: Schema.NullOr(Schema.Literals(["name", "count", "views"])),
	sortDir: SortDir,
})
export type PanelState = typeof PanelState.Type
