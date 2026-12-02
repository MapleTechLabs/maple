import { ChartEnvMessages } from "@maple/views/charts/chart-env"
import * as Chart from "@maple/views/charts/chart"
import { Schema } from "effect"
import { defineMessageUnion } from "foldkit/message"
import { CachedOf } from "../../data/cached"
import { LoadFailure } from "@maple/views/data/load-failure"
import { BreakdownRequest, EntryRequest, TimeseriesRequest } from "./requests"
import { MetricEntry } from "../../native/pages/metrics/catalog"
import { BreakdownRow, SeriesPoint } from "../../native/pages/metric-detail/fetch"

export const Message = defineMessageUnion({
	CompletedReadClock: { nowMs: Schema.Number },
	SucceededFetchEntry: {
		key: Schema.String,
		entry: Schema.NullOr(MetricEntry),
		fetchedAtMs: Schema.Number,
	},
	FailedFetchEntry: { key: Schema.String, failure: LoadFailure },
	/** The result cache answered first; `request` is the read the fetch then repeats. */
	FoundCachedEntry: { request: EntryRequest, cached: CachedOf(Schema.NullOr(MetricEntry)) },
	SucceededFetchTimeseries: {
		key: Schema.String,
		points: Schema.Array(SeriesPoint),
		fetchedAtMs: Schema.Number,
	},
	FailedFetchTimeseries: { key: Schema.String, failure: LoadFailure },
	FoundCachedTimeseries: { request: TimeseriesRequest, cached: CachedOf(Schema.Array(SeriesPoint)) },
	SucceededFetchBreakdown: {
		key: Schema.String,
		rows: Schema.Array(BreakdownRow),
		fetchedAtMs: Schema.Number,
	},
	FailedFetchBreakdown: { key: Schema.String, failure: LoadFailure },
	FoundCachedBreakdown: { request: BreakdownRequest, cached: CachedOf(Schema.Array(BreakdownRow)) },
	ClickedBack: {},
	ClickedRefresh: {},
	CompletedReadRefreshClock: { nowMs: Schema.Number },
	ChangedRange: { range: Schema.String },
	ClickedWidenRange: {},
	...ChartEnvMessages,
	GotChartMessage: { message: Chart.Message },
})
export type Message = typeof Message.Type
