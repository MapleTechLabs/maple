/**
 * One request planner for dashboard widgets — the browser and the share API
 * both go through it.
 *
 * `toWidgetRequest` (`@maple/widgets/dashboard`) lowers a stored data source to
 * `{ endpoint, params }`. What is left before that request can execute — pick
 * the window (a pinned tile beats the board), fill the time macros, substitute
 * dashboard variables, pin the fetch strategy, flag a list scan over the cap —
 * is exactly the part that used to live twice: once inside the signed-in
 * `useWidgetDataSource` hook and once, re-derived, inside the share resolver.
 * The copies disagreed (the share ran query-set and raw-SQL widgets with their
 * `$vars` unsubstituted, and every widget on the batch window even when pinned),
 * so a shared board showed different numbers than the board it shared.
 *
 * Pure and host-free: no React, no Effect, no clock beyond the optional
 * `nowMs`. The input is the *structural* `{ endpoint, params }` rather than a
 * `@maple/widgets` type so this package keeps not importing `@maple/widgets`
 * (see `query-set/dispatch.ts`).
 */
import { interpolateWidgetParams, type VariableValues } from "./dashboard-variables/interpolate"
import { interpolateTimeMacros } from "./dashboard-variables/time-macros"
import { parseWarehouseDateTime, resolveTimeRangeWindow, type TimeRangeInput } from "./datetime"
import { LIST_ENDPOINTS, MAX_LIST_RANGE_SECONDS } from "./limits"
import { Number as Num, Array as Arr, String as Str, Option } from "effect"

export interface WidgetWindow {
	readonly startTime: string
	readonly endTime: string
}

export interface PlanWidgetRequestInput {
	/** The lowered request — `toWidgetRequest(dataSource)`. */
	readonly request: { readonly endpoint: string; readonly params: Record<string, unknown> }
	/** The board's resolved window; the fallback when the widget pins none. */
	readonly dashboardWindow: WidgetWindow
	/** The widget's own `timeRange`, when the tile is pinned to a window of its own. */
	readonly widgetTimeRange?: TimeRangeInput
	/** Resolved dashboard variable values; `{}` when the board has none. */
	readonly variableValues?: VariableValues
	/**
	 * How many points the tile can display. Attached only to timeseries
	 * requests, where the query-set runner switches its auto bucket to the width
	 * model; other endpoints never see it, so it cannot perturb their cache keys.
	 */
	readonly maxDataPoints?: number
	/** Clock for resolving a relative pinned range; tests inject it. */
	readonly nowMs?: number
	/** Cache-grid snapping of a relative pinned range; default on, as in the browser. */
	readonly snap?: boolean
}

export interface PlannedWidgetRequest {
	readonly kind: "request"
	readonly endpoint: string
	/**
	 * Fully interpolated params — macros then variables, in that order, plus the
	 * window and the pinned strategy. This is the payload the browser sends and
	 * the server executes; both hosts read the window back out of `window`.
	 */
	readonly params: Record<string, unknown>
	readonly window: WidgetWindow
	/**
	 * A list-shaped endpoint over a window wider than `MAX_LIST_RANGE_SECONDS`.
	 * The planner only reports it; the browser refuses and offers to narrow, the
	 * share server narrows and says so. Different UX, one detection.
	 */
	readonly exceedsListCap: boolean
}

export interface DisabledWidgetRequest {
	readonly kind: "disabled"
	/**
	 * - `invalid_widget_time_range`: the tile pins a range that cannot be resolved.
	 * - `metric_not_selected`: a metrics-source query with no metric name. The
	 *   server would reject it (`"Metric source requires a metric name"`), so the
	 *   request is never sent — a half-configured tile is a state, not an error.
	 */
	readonly reason: "invalid_widget_time_range" | "metric_not_selected"
}

export type WidgetRequestPlan = PlannedWidgetRequest | DisabledWidgetRequest

/** The empty-range fallback every dashboard tile pins, on both hosts. */
export const WIDGET_FETCH_STRATEGY = { enableEmptyRangeFallback: false } as const

/** Endpoints whose params carry `maxDataPoints`: `QUERY_RESULT_ENDPOINTS.timeseries` and `PROMQL_ENDPOINT`. */
const MAX_DATA_POINTS_ENDPOINTS: ReadonlySet<string> = new Set([
	"custom_query_builder_timeseries",
	"promql_chart",
])

/** Query-set endpoints: `params.queries` is an array of query-builder drafts. */
const QUERY_SET_ENDPOINTS = new Set([
	"custom_query_builder_timeseries",
	"custom_query_builder_breakdown",
	"custom_query_builder_list",
])
/** Legacy flat custom-chart endpoints: `params.source` + `params.filters.metricName`. */
const CUSTOM_CHART_ENDPOINTS = new Set(["custom_timeseries", "custom_breakdown"])

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Arr.isArray(value)

const isBlank = (value: unknown): boolean => typeof value !== "string" || Str.trim(value) === ""

/**
 * A metrics-source request that names no metric. Checked on the interpolated
 * params so a `$metric` variable that resolved to a real name passes, and one
 * that resolved to nothing is caught the same as a blank draft.
 */
function isMetricNotSelected(endpoint: string, params: Record<string, unknown>): boolean {
	if (QUERY_SET_ENDPOINTS.has(endpoint)) {
		const queries = params.queries
		if (!Arr.isArray(queries)) return false
		return Arr.some(
			queries,
			(query) =>
				isRecord(query) &&
				query.dataSource === "metrics" &&
				query.enabled !== false &&
				isBlank(query.metricName),
		)
	}
	if (CUSTOM_CHART_ENDPOINTS.has(endpoint)) {
		if (params.source !== "metrics") return false
		const filters = params.filters
		return !isRecord(filters) || isBlank(filters.metricName)
	}
	return false
}

export const windowSeconds = (window: WidgetWindow): number =>
	Num.ReducerMax.combine(
		0,
		Num.divideUnsafe(
			Num.subtract(parseWarehouseDateTime(window.endTime), parseWarehouseDateTime(window.startTime)),
			1000,
		),
	)

export function planWidgetRequest(input: PlanWidgetRequestInput): WidgetRequestPlan {
	let window: WidgetWindow = input.dashboardWindow
	if (input.widgetTimeRange !== undefined) {
		const resolved = resolveTimeRangeWindow(input.widgetTimeRange, {
			snap: input.snap,
			...Option.match(Option.fromUndefinedOr(input.nowMs), {
				onNone: () => undefined,
				onSome: (nowMs) => ({ nowMs }),
			}),
		})
		if (resolved === null) return { kind: "disabled", reason: "invalid_widget_time_range" }
		window = resolved
	}

	const { endpoint, params } = input.request
	const maxDataPoints = MAX_DATA_POINTS_ENDPOINTS.has(endpoint) ? input.maxDataPoints : undefined

	// Macros first, then variables — the same order the browser has always used,
	// so a `$__startTime` inside a variable's value is never re-expanded.
	const withMacros = interpolateTimeMacros(
		{
			...params,
			strategy: WIDGET_FETCH_STRATEGY,
			...Option.match(Option.fromUndefinedOr(maxDataPoints), {
				onNone: () => undefined,
				onSome: (maxDataPoints) => ({ maxDataPoints }),
			}),
			startTime: window.startTime,
			endTime: window.endTime,
		},
		window,
	)
	const interpolated =
		input.variableValues === undefined
			? withMacros
			: interpolateWidgetParams(withMacros, input.variableValues)

	if (isMetricNotSelected(endpoint, interpolated)) {
		return { kind: "disabled", reason: "metric_not_selected" }
	}

	return {
		kind: "request",
		endpoint,
		params: interpolated,
		window,
		exceedsListCap: LIST_ENDPOINTS.has(endpoint) && windowSeconds(window) > MAX_LIST_RANGE_SECONDS,
	}
}
