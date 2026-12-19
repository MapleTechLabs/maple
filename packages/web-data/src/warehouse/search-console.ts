// Google Search Console performance for the /analytics Search tab. Each read names one enabled
// property; see packages/query-engine/src/ch/queries/search-console.ts for the grains.

import { Effect } from "effect"
import {
	SearchConsoleLandingPagesRequest,
	SearchConsoleOverviewRequest,
	SearchConsoleTimeseriesRequest,
	SearchConsoleTopQueriesRequest,
} from "@maple/domain/http"
import { decodeInput } from "./effect-utils"
import { runInternalHttp } from "./internal-http"

export type GetSearchConsoleOverviewInput = typeof SearchConsoleOverviewRequest.Encoded
export type GetSearchConsoleTimeseriesInput = typeof SearchConsoleTimeseriesRequest.Encoded
export type GetSearchConsoleTopQueriesInput = typeof SearchConsoleTopQueriesRequest.Encoded
export type GetSearchConsoleLandingPagesInput = typeof SearchConsoleLandingPagesRequest.Encoded

export const getSearchConsoleOverview = Effect.fn("QueryEngine.getSearchConsoleOverview")(function* ({
	data,
}: {
	data: GetSearchConsoleOverviewInput
}) {
	const payload = yield* decodeInput(SearchConsoleOverviewRequest, data, "getSearchConsoleOverview")
	const result = yield* runInternalHttp("searchConsoleOverview", (client) =>
		client.queryEngine.searchConsoleOverview({ payload }),
	)
	return result.data
})

export const getSearchConsoleTimeseries = Effect.fn("QueryEngine.getSearchConsoleTimeseries")(function* ({
	data,
}: {
	data: GetSearchConsoleTimeseriesInput
}) {
	const payload = yield* decodeInput(SearchConsoleTimeseriesRequest, data, "getSearchConsoleTimeseries")
	const result = yield* runInternalHttp("searchConsoleTimeseries", (client) =>
		client.queryEngine.searchConsoleTimeseries({ payload }),
	)
	return result.data
})

export const getSearchConsoleTopQueries = Effect.fn("QueryEngine.getSearchConsoleTopQueries")(function* ({
	data,
}: {
	data: GetSearchConsoleTopQueriesInput
}) {
	const payload = yield* decodeInput(SearchConsoleTopQueriesRequest, data, "getSearchConsoleTopQueries")
	const result = yield* runInternalHttp("searchConsoleTopQueries", (client) =>
		client.queryEngine.searchConsoleTopQueries({ payload }),
	)
	return result.data
})

export const getSearchConsoleLandingPages = Effect.fn("QueryEngine.getSearchConsoleLandingPages")(function* ({
	data,
}: {
	data: GetSearchConsoleLandingPagesInput
}) {
	const payload = yield* decodeInput(SearchConsoleLandingPagesRequest, data, "getSearchConsoleLandingPages")
	const result = yield* runInternalHttp("searchConsoleLandingPages", (client) =>
		client.queryEngine.searchConsoleLandingPages({ payload }),
	)
	return result.data
})
