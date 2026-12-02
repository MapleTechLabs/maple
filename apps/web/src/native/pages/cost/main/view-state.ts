// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** What the Cost page's view parts read: the Model, the search and every read, gathered once. */
import type { Html } from "@effect/ui/html"
import type {
	CostBreakdownResponse,
	CostServiceLinkListResponse,
	CostSourceSummary,
	CostTimeseriesResponse,
	CostTotalsResponse,
} from "@maple/domain/http"
import type * as Policy from "@maple/domain/policy"
import type { ThemeColors } from "@maple/views/charts/theme-colors"
import type { LoadFailure } from "@maple/views/data/load-failure"
import type { AsyncResult } from "effect/reactivity"
import type { CostFacets, Search } from "../shared/derive"
import type { CostModel } from "./def"
import type { CostMessage } from "./messages"

export type H = Html.H<CostMessage>

export type Read<A> = AsyncResult.AsyncResult<A, LoadFailure>

export type CostView = Readonly<{
	model: CostModel
	search: Search
	/** The org's sources, without those removed since they were read. */
	sources: ReadonlyArray<CostSourceSummary>
	window: Readonly<{ startTime: string; endTime: string }> | null
	nowMs: number
	timeZone: string
	totals: Read<CostTotalsResponse>
	timeseries: Read<CostTimeseriesResponse>
	breakdown: Read<CostBreakdownResponse>
	facets: Read<CostFacets>
	links: Read<CostServiceLinkListResponse>
	/** Null until the session answers. */
	grants: ReadonlyArray<Policy.Permission> | null
	/** The chart's colours once the chart host loaded; null before. */
	theme: ThemeColors | null
}>
