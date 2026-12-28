import type { VercelDeploymentSummary } from "@maple/domain/http"
import { Number as Num, Array as Arr, Option, Schema } from "effect"
import type { TimeWindow } from "../../../../data/time-range"
import type { TimeSearch } from "../../../../kit/view-tabs"
import { toEpochMs } from "@maple/ui/lib/time-format"

// The Vercel reads as Effects; each page wraps them in its own Commands.

/** The request series and AI Gateway reads: the window, its bucket, and one project or all. */
export const SeriesInput = Schema.Struct({
	startTime: Schema.String,
	endTime: Schema.String,
	bucketSeconds: Schema.Number,
	projectId: Schema.optional(Schema.String),
	/** The request series' breakdown filter (the traffic tab's clicked row). */
	filterBy: Schema.optional(
		Schema.Literals(["path", "host", "region", "source", "cache", "waf", "status"]),
	),
	filterValue: Schema.optional(Schema.String),
})

export type SeriesInput = typeof SeriesInput.Type

/** Both pages' default window; matches the API's. */
export const DEFAULT_PRESET = "24h"

/**
 * The page's time search for links out of it: with no range in the URL the page shows its default
 * 24 hours, and the logs or traces explorer must open on the same window, not its own default.
 */
export const linkTime = (time: TimeSearch): TimeSearch =>
	time.startTime === undefined && time.timePreset === undefined
		? { ...time, timePreset: DEFAULT_PRESET }
		: time

const BUCKET_STEPS = [60, 120, 300, 600, 900, 1800, 3600, 7200, 21_600, 43_200, 86_400]

/**
 * About 120 points over the window, a minute at least (the API's floor). Finer than the shared
 * infra rule (five minutes at least, for scraped metrics): the drains send every request, so a
 * ten-minute window still draws a line.
 */
export const vercelBucketSeconds = (window: Pick<TimeWindow, "startTime" | "endTime">): number => {
	const seconds = Num.ReducerMax.combine(
		0,
		Num.divideUnsafe(Num.subtract(toEpochMs(window.endTime), toEpochMs(window.startTime)), 1000),
	)
	return Option.getOrElse(
		Arr.findFirst(BUCKET_STEPS, (step) => Num.multiply(step, 120) >= seconds),
		() => 86_400,
	)
}

/** The window's series input, bucketed for about 120 points. */
export const seriesInput = (window: TimeWindow): SeriesInput => ({
	startTime: window.startTime,
	endTime: window.endTime,
	bucketSeconds: vercelBucketSeconds(window),
})

/** The Speed Insights and Web Analytics reads: the window, for one project or all. */
export const WindowInput = Schema.Struct({
	startTime: Schema.String,
	endTime: Schema.String,
	projectId: Schema.optional(Schema.String),
	/** A Real users filter: a route or device (Speed Insights), a page, referrer or country (Web Analytics). */
	filterBy: Schema.optional(Schema.Literals(["route", "device", "page", "referrer", "country"])),
	filterValue: Schema.optional(Schema.String),
})

export type WindowInput = typeof WindowInput.Type

export const ProjectInput = Schema.Struct({
	startTime: Schema.String,
	endTime: Schema.String,
	projectId: Schema.String,
})

export type ProjectInput = typeof ProjectInput.Type

/** The traffic tab's breakdown: one project's requests by one log attribute. */
export const BreakdownInput = Schema.Struct({
	startTime: Schema.String,
	endTime: Schema.String,
	projectId: Schema.String,
	dimension: Schema.Literals(["path", "host", "region", "source", "cache", "waf", "status"]),
	status: Schema.optional(Schema.Literals(["4xx", "5xx"])),
	filterBy: Schema.optional(
		Schema.Literals(["path", "host", "region", "source", "cache", "waf", "status"]),
	),
	filterValue: Schema.optional(Schema.String),
})

export type BreakdownInput = typeof BreakdownInput.Type

/** `vercelFunctionsResultAtom({ data })`. */
/** One project's functions per bucket, for every route or the one in `route`. */
export const FunctionSeriesInput = Schema.Struct({
	startTime: Schema.String,
	endTime: Schema.String,
	bucketSeconds: Schema.Number,
	projectId: Schema.String,
	route: Schema.optional(Schema.String),
	host: Schema.optional(Schema.String),
})

export type FunctionSeriesInput = typeof FunctionSeriesInput.Type

/** How many deployments the lists show. */
export const DEPLOYMENTS_LIMIT = 20

/** `newest`, then the production deployments older than all of it. */
export const withOlderProduction = (
	newest: ReadonlyArray<VercelDeploymentSummary>,
	production: ReadonlyArray<VercelDeploymentSummary>,
): ReadonlyArray<VercelDeploymentSummary> => {
	const seen = new Set(Arr.map(newest, (deployment) => deployment.id))
	return Arr.appendAll(
		newest,
		Arr.filter(production, (deployment) => !seen.has(deployment.id)),
	)
}
