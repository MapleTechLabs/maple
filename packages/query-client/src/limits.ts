// Query time-range limits — single source of truth
//
// These ceilings used to be duplicated as ad-hoc constants across the query
// engine, the MCP tools, and the v2 public API, which drifted: dashboards were
// capped at 7 days by an MCP whitelist while the engine happily served 31, and
// several MCP tools silently clamped results to a week. Everything that bounds
// a time range now reads from here.
//
// Pure — no drivers, no Effect — so this module is safe to re-export from the
// package root barrel and import from the web bundle.
//
// The relative-shorthand *grammar* lives in `./datetime` alongside the rest of
// the date math; this module only decides what is too wide.

import * as Num from "effect/Number"
import { relativeRangeSeconds } from "./datetime"

/**
 * The dashboard's "1mo" preset is a calendar month on the viewer's wall clock: up to 31 days, plus
 * an hour when it crosses a DST change. Raw tables keep 30 days, so the slack reads no more data.
 */
const ONE_MONTH_PRESET_SECONDS = Num.multiply(Num.multiply(Num.multiply(60, 60), 24), 32)

/** Widest window any query kind may span, timeseries aside. */
export const MAX_QUERY_RANGE_SECONDS = ONE_MONTH_PRESET_SECONDS

/**
 * Timeseries read the 365-day hourly rollups, and the service pages offer presets up to 12 months
 * (a calendar year, a leap day and a DST hour included). Raw tables keep 30 days, which bounds the rest.
 */
export const MAX_TIMESERIES_RANGE_SECONDS = Num.multiply(Num.multiply(Num.multiply(60, 60), 24), 367)

/**
 * The widest window one PromQL query may read once range selectors, `offset`, `@` and subqueries
 * are applied: past the longest metric retention (365-day rollups) plus a lookback margin.
 */
export const MAX_PROMQL_READ_WINDOW_SECONDS = Num.multiply(Num.multiply(Num.multiply(60, 60), 24), 400)

/**
 * List queries (recent traces/logs tiles) scan raw rows rather than a rollup,
 * so they carry a much tighter ceiling than charts.
 */
export const MAX_LIST_RANGE_SECONDS = Num.multiply(Num.multiply(Num.multiply(60, 60), 24), 7)

/**
 * Reads that group `trace_index` (the trace list paged over it, the `root` facet) visit every
 * index row of the window, so they take a day at most. The default trace list is not bound by it.
 */
export const MAX_TRACE_INDEX_RANGE_SECONDS = Num.multiply(Num.multiply(60, 60), 24)

/** Breakdown queries (pie/bar/heatmap/funnel) aggregate across a whole window. */
export const MAX_BREAKDOWN_RANGE_SECONDS = ONE_MONTH_PRESET_SECONDS

/**
 * Product events are orders of magnitude fewer than spans, and product questions (which plan
 * converts, which source retains) are asked over a quarter.
 */
export const MAX_PRODUCT_EVENTS_BREAKDOWN_RANGE_SECONDS = Num.multiply(
	Num.multiply(Num.multiply(60, 60), 24),
	93,
)

/** The widest window a breakdown over `source` may cover. */
export const maxBreakdownRangeSeconds = (source: string): number =>
	source === "product_events" ? MAX_PRODUCT_EVENTS_BREAKDOWN_RANGE_SECONDS : MAX_BREAKDOWN_RANGE_SECONDS

/**
 * A breakdown with no narrowing filter scans the entire partition prefix, so it
 * gets a far tighter ceiling than a filtered one. Product events are exempt: an
 * org's whole event table over a quarter is a smaller read than a day of spans.
 */
export const MAX_UNFILTERED_BREAKDOWN_RANGE_SECONDS = Num.multiply(Num.multiply(60, 60), 24)

/**
 * Most stored spans a breakdown may read from raw `traces`: ~15s at the ~12M spans/s
 * measured on prod (2026-10-25), against the aggregation profile's 30s limit.
 */
export const MAX_RAW_BREAKDOWN_SPANS = 200_000_000

/** At or under this, even the heaviest org (~31M spans/hour) fits the span budget. */
export const MIN_SPAN_ESTIMATE_RANGE_SECONDS = Num.multiply(Num.multiply(60, 60), 3)

/** Point budget for a single timeseries response. */
export const MAX_TIMESERIES_POINTS = 1_500

/** Total point budget (metrics × buckets) for a batched metrics sparklines response. */
export const MAX_SPARKLINES_POINTS = 10_000

/**
 * Endpoints whose result is a raw-row list, and which therefore obey
 * `MAX_LIST_RANGE_SECONDS` rather than the chart ceilings.
 *
 * Lives here rather than beside either consumer because both the browser (which
 * offers a "narrow the range" affordance) and the share resolver (which clamps
 * silently, having no affordance to offer) have to agree on the set. Two copies
 * would drift into a tile that narrows in one surface and scans in the other.
 */
export const LIST_ENDPOINTS: ReadonlySet<string> = new Set([
	"custom_query_builder_list",
	"list_traces",
	"list_logs",
])

/**
 * Attribute/metric discovery reads pre-aggregated hourly rollups, so it can
 * span wider than the raw-row list cap.
 */
export const MAX_DISCOVERY_RANGE_SECONDS = Num.multiply(Num.multiply(Num.multiply(60, 60), 24), 30)

/** Log-pattern mining clusters raw message bodies — expensive, keep it short. */
export const MAX_LOG_PATTERN_RANGE_SECONDS = Num.multiply(Num.multiply(60, 60), 24)

export type QueryRangeKind = "timeseries" | "list" | "breakdown"

/** The ceiling that applies to a given query kind. */
export function maxRangeSecondsForKind(kind: QueryRangeKind): number {
	switch (kind) {
		case "list":
			return MAX_LIST_RANGE_SECONDS
		case "breakdown":
			return MAX_BREAKDOWN_RANGE_SECONDS
		case "timeseries":
			return MAX_TIMESERIES_RANGE_SECONDS
	}
}

export type TimeWindowViolation = "empty" | "too_wide"

/**
 * Why the API refuses a `[startMs, endMs]` window, or `undefined` when it serves
 * it. Shared so clients that derive a window from a response (a trace's own
 * bounds) can be property-tested against the rule the server enforces.
 */
export function timeWindowViolation(
	startMs: number,
	endMs: number,
	maxSeconds: number,
): TimeWindowViolation | undefined {
	if (!(endMs > startMs)) return "empty"
	if (Num.divideUnsafe(Num.subtract(endMs, startMs), 1000) > maxSeconds) return "too_wide"
	return undefined
}

const SECONDS_PER_HOUR = 3600
const SECONDS_PER_DAY = Num.multiply(SECONDS_PER_HOUR, 24)

/**
 * Render a duration as human copy for error messages — "7 days", "24 hours".
 * Keeps every "maximum range is …" string derived from the constants above so
 * changing a limit can never leave stale copy behind.
 */
export function formatRangeSeconds(seconds: number): string {
	if (seconds >= SECONDS_PER_DAY && Num.remainder(seconds, SECONDS_PER_DAY) === 0) {
		const days = Num.divideUnsafe(seconds, SECONDS_PER_DAY)
		return `${days} day${days === 1 ? "" : "s"}`
	}
	if (seconds >= SECONDS_PER_HOUR && Num.remainder(seconds, SECONDS_PER_HOUR) === 0) {
		const hours = Num.divideUnsafe(seconds, SECONDS_PER_HOUR)
		return `${hours} hour${hours === 1 ? "" : "s"}`
	}
	const minutes = Num.round(Num.divideUnsafe(seconds, 60), 0)
	return `${minutes} minute${minutes === 1 ? "" : "s"}`
}

export interface RelativeRangeValidation {
	readonly ok: boolean
	/** Populated when `ok` is false — ready to surface to an agent or a user. */
	readonly error?: string
	/** Parsed duration, present whenever the shorthand was well-formed. */
	readonly seconds?: number
}

/**
 * Validate a relative range shorthand against a ceiling. Returns a structured
 * result rather than throwing so MCP tools can turn it straight into an error
 * response — the point of this whole module is that nothing silently downgrades
 * an out-of-range request any more.
 */
export function validateRelativeRange(
	shorthand: string,
	maxSeconds: number = MAX_QUERY_RANGE_SECONDS,
): RelativeRangeValidation {
	const seconds = relativeRangeSeconds(shorthand)
	if (seconds === null) {
		return {
			ok: false,
			error: `Invalid time range "${shorthand}". Use a relative shorthand like "15m", "6h", "7d", "2w", "3mo", or "today".`,
		}
	}

	if (seconds > maxSeconds) {
		return {
			ok: false,
			seconds,
			error: `Time range "${shorthand}" exceeds the maximum supported range of ${formatRangeSeconds(maxSeconds)}.`,
		}
	}

	return { ok: true, seconds }
}
