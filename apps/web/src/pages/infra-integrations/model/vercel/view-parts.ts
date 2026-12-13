import * as Num from "effect/Number"
import type { VercelAiGatewayBucket } from "@maple/domain/http"
import { errorRateLevel } from "@maple/ui/lib/error-rate"
import { EMPTY_VALUE, formatPercent } from "@maple/ui/lib/format"
import type { TimeWindow } from "../../../../data/time-range"
import { AppRoute, hrefOf } from "../../../../route/index"
import type { TimeSearch } from "../../../../kit/view-tabs"
import { seriesInput } from "./data"
import { fillBuckets, zeroAiGatewayBucket } from "./list-model"

// What both Vercel pages share outside their views: the clock, the rate formats, the project link
// and the tables' row classes.

export type Clock = Readonly<{ nowMs: number; timeZone: string }>

/** `aiGateway.timeseries` with the window's empty buckets filled. */
export const fillAiSeries = (rows: ReadonlyArray<VercelAiGatewayBucket>, window: TimeWindow | null) =>
	window === null ? rows : fillBuckets(rows, seriesInput(window), zeroAiGatewayBucket)

/** A 0–100 share as text, or the empty value without a denominator. */
export const percentText = (percent: number | null) =>
	percent === null ? EMPTY_VALUE : formatPercent(Num.divideUnsafe(percent, 100))

export const errorTone = (percent: number | null) =>
	errorRateLevel(percent === null ? 0 : Num.divideUnsafe(percent, 100))

export const projectHref = (projectId: string, time: TimeSearch) =>
	hrefOf(AppRoute.InfraVercelProject({ projectId, search: time }))

/** A Vercel table's leading column: it takes the room the numbers leave. */
export const LEAD_COLUMN = "w-0 flex-1 min-w-[200px]"

/** A Vercel table body row. */
export const ROW_CLASS = "flex items-center gap-4 border-b border-border/40 px-4 py-3 last:border-0"
