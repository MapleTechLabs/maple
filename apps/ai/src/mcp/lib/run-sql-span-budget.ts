import { Number as Num, Effect, Option, Array as Arr, String as Str } from "effect"
import { CH, formatWarehouseDateTime, parseWarehouseDateTime } from "@maple/query-engine"
import { rawBreakdownSpanVerdict } from "@maple/query-engine/runtime"
import { WarehouseExecutor } from "@maple/query-engine/observability"
import { identifierText, referencedTableNames } from "./sql-identifiers"
import { withTenantExecutor } from "./query-warehouse"

/**
 * Spans a raw `traces` read of the attribute maps gets through in run_sql's 10-second limit
 * (max_threads=2): 3-7M spans/s measured on prod on 2026-11-07, so 30M leaves headroom.
 */
export const ATTRIBUTE_SCAN_SPAN_BUDGET = 30_000_000

/**
 * Searching inside attribute values (substring, LIKE, regex, a whole map as text) runs slower than
 * reading a key: on prod 2026-11-23..29, 4 of the 7 scans estimated at 17-30M spans that timed out
 * searched values. Such a scan gets the budget divided by this.
 */
export const VALUE_SEARCH_COST = 1.5

/** At or under an hour the estimate costs more than the scans it would stop. */
const MIN_ESTIMATED_RANGE_MS = Num.multiply(Num.multiply(60, 60), 1000)

export interface AttributeScan {
	readonly startTime: string
	readonly endTime: string
	/** The services the query filters to; undefined means every service. */
	readonly services: ReadonlyArray<string> | undefined
	/** The window came from the SQL's own Timestamp bounds, not start_time/end_time. */
	readonly literalWindow: boolean
	/** The query searches inside attribute values rather than reading keys. */
	readonly valueSearch: boolean
}

const toMs = parseWarehouseDateTime

const MAP_READ = /\b(?:SpanAttributes|ResourceAttributes)\b/
const MAP = String.raw`(?:[A-Za-z_]\w*\.)?(?:SpanAttributes|ResourceAttributes)`
const VALUE_SEARCH = new RegExp(
	Arr.join(
		[
			// A whole map as text or a list of values.
			String.raw`\b(?:toString|mapValues|toJSONString)\s*\(\s*${MAP}\s*\)`,
			// A search function over a map value.
			String.raw`\b(?:position\w*|match|like|ilike|notLike|notILike|multiSearch\w*|multiMatch\w*|extract\w*|hasToken\w*|countSubstrings\w*)\s*\(\s*${MAP}\s*\[`,
			// `Map['k'] LIKE '%x%'`.
			String.raw`${MAP}\s*\[[^\]]*\]\s*(?:NOT\s+)?I?LIKE\b`,
		],
		"|",
	),
	"i",
)
const TRACE_ID_FILTER = /\bTraceId\s*(?:=|\bIN\b)/i
const OWN_TIMESTAMP_BOUND = /\bTimestamp\s*(?:>=?|<=?|\bBETWEEN\b)/i
const DATE_TIME = String.raw`'(\d{4}-\d\d-\d\d[ T]\d\d:\d\d:\d\d)(?:\.\d+)?Z?'`
const LOWER_BOUND = new RegExp(String.raw`\bTimestamp\s*>=?\s*(?:toDateTime(?:64)?\(\s*)?${DATE_TIME}`, "gi")
const UPPER_BOUND = new RegExp(String.raw`\bTimestamp\s*<=?\s*(?:toDateTime(?:64)?\(\s*)?${DATE_TIME}`, "gi")

/** The window of the SQL's own `Timestamp >= '...'` / `<= '...'` bounds, when it has both. */
const literalWindow = (sql: string): { readonly startTime: string; readonly endTime: string } | undefined => {
	const lower = Arr.map(Arr.fromIterable(Str.matchAll(LOWER_BOUND)(sql)), (m) =>
		Str.replace("T", " ")(m[1] ?? ""),
	)
	const upper = Arr.map(Arr.fromIterable(Str.matchAll(UPPER_BOUND)(sql)), (m) =>
		Str.replace("T", " ")(m[1] ?? ""),
	)
	// More than one bound of a side means OR-ed windows or a subquery's own range: no guess.
	const [startTime, ...extraLower] = lower
	const [endTime, ...extraUpper] = upper
	if (startTime === undefined || endTime === undefined || extraLower.length > 0 || extraUpper.length > 0)
		return undefined
	return { startTime, endTime }
}

const quoted = (list: string) =>
	Arr.map(Arr.fromIterable(Str.matchAll(/'((?:[^'\\]|\\.)*)'/g)(list)), (m) => m[1] ?? "")

/**
 * The services a query keeps: one `ServiceName = 'x'` or `ServiceName IN ('a', 'b')`, or none
 * (every service). Any other use of `ServiceName` in a filter reads as unknown.
 */
const serviceFilter = (sql: string): Option.Option<ReadonlyArray<string> | undefined> => {
	const masked = identifierText(sql)
	const filters = Arr.fromIterable(
		Str.matchAll(/\bServiceName\s*(=|!=|<>|\bNOT\s+IN\b|\bIN\b|\bI?LIKE\b|\bNOT\s+I?LIKE\b)/gi)(masked),
	)
	if (filters.length === 0) return Option.some(undefined)
	const [only, ...others] = filters
	if (only === undefined || others.length > 0) return Option.none()
	const op = Str.toUpperCase(only[1] ?? "")
	const rest = Str.slice(Num.sum(only.index ?? 0, only[0].length))(sql)
	if (op === "=") {
		const value = Str.match(/^\s*'((?:[^'\\]|\\.)*)'/)(rest)
		return Option.map(value, (m) => [m[1] ?? ""])
	}
	if (op === "IN") {
		if (/^\s*\(\s*(?:SELECT|WITH)\b/i.test(rest)) return Option.none()
		const list = Str.match(/^\s*\(([^)]*)\)/)(rest)
		return Option.flatMap(list, (m) => {
			const values = quoted(m[1] ?? "")
			return values.length === 0 ? Option.none() : Option.some(values)
		})
	}
	return Option.none()
}

/**
 * A raw `traces` read of the attribute maps over a window long enough to time out, with the
 * services it keeps. Undefined when the query is not one, or its shape is not one we can size.
 */
export const attributeScanOf = (
	sql: string,
	window: { readonly startTime: string; readonly endTime: string; readonly applied: boolean },
): AttributeScan | undefined => {
	const masked = identifierText(sql)
	if (!Arr.contains(referencedTableNames(sql), "traces") || !MAP_READ.test(masked)) return undefined
	if (TRACE_ID_FILTER.test(masked)) return undefined
	// A narrower bound of its own, or a LIMIT with no ORDER BY, can stop well short of the window.
	if (window.applied && OWN_TIMESTAMP_BOUND.test(Str.replace(/\$__timeFilter\([^)]*\)/g, "")(masked)))
		return undefined
	if (/\bLIMIT\b/i.test(masked) && !/\bORDER\s+BY\b/i.test(masked)) return undefined
	const own = window.applied ? undefined : literalWindow(sql)
	const range = window.applied ? window : own
	if (range === undefined) return undefined
	if (Num.subtract(toMs(range.endTime), toMs(range.startTime)) <= MIN_ESTIMATED_RANGE_MS) return undefined
	const services = serviceFilter(sql)
	if (Option.isNone(services)) return undefined
	return {
		startTime: range.startTime,
		endTime: range.endTime,
		services: services.value,
		literalWindow: own !== undefined,
		valueSearch: VALUE_SEARCH.test(masked),
	}
}

/** The spans a scan of this shape gets through before the time limit. */
export const budgetFor = (scan: AttributeScan): number =>
	scan.valueSearch
		? Num.round(Num.divideUnsafe(ATTRIBUTE_SCAN_SPAN_BUDGET, VALUE_SEARCH_COST), 0)
		: ATTRIBUTE_SCAN_SPAN_BUDGET

/** Shortest window offered, so a refusal never suggests a few seconds. */
const MIN_SUGGESTED_MINUTES = 5

/**
 * The latest window ending at the scan's end that fits the budget: whole hours when an hour fits,
 * otherwise minutes. Undefined when even five minutes would not.
 */
export const fittingWindow = (
	scan: AttributeScan,
	estimatedSpans: number,
	budget = budgetFor(scan),
): { readonly startTime: string; readonly endTime: string } | undefined => {
	const endMs = toMs(scan.endTime)
	const rangeMinutes = Num.divideUnsafe(Num.subtract(endMs, toMs(scan.startTime)), 60_000)
	// Multiply first, as rawBreakdownSpanVerdict does, so an exact fit does not land just under.
	const minutes = Math.floor(
		Num.divideUnsafe(Num.multiply(budget, rangeMinutes), Num.ReducerMax.combine(1, estimatedSpans)),
	)
	const fitted = minutes >= 60 ? Num.multiply(Math.floor(Num.divideUnsafe(minutes, 60)), 60) : minutes
	if (fitted < MIN_SUGGESTED_MINUTES) return undefined
	return {
		startTime: formatWarehouseDateTime(Num.subtract(endMs, Num.multiply(fitted, 60_000))),
		endTime: scan.endTime,
	}
}

/** The SQL with its own lower Timestamp bound moved to `startTime`; undefined when it has no single one. */
export const withLowerBound = (sql: string, startTime: string): string | undefined => {
	const [bound, ...others] = Arr.fromIterable(Str.matchAll(LOWER_BOUND)(sql))
	if (bound === undefined || others.length > 0) return undefined
	// LOWER_BOUND always holds a quoted literal.
	const at = Num.sum(
		bound.index ?? 0,
		Option.getOrElse(Str.indexOf("'")(bound[0]), () => 0),
	)
	return `${Str.slice(0, at)(sql)}'${startTime}'${Str.slice(Num.sum(bound.index ?? 0, bound[0].length))(sql)}`
}

const compact = (n: number): string =>
	n >= 1e9
		? `${Num.divideUnsafe(n, 1e9).toFixed(1)}B`
		: n >= 1e6
			? `${Num.round(Num.divideUnsafe(n, 1e6), 0)}M`
			: String(Num.round(n, 0))

const plural = (n: number, unit: string) => `${n} ${unit}${n === 1 ? "" : "s"}`

const describeMinutes = (minutes: number) =>
	minutes < 60
		? plural(minutes, "minute")
		: minutes >= Num.multiply(48, 60) && Num.remainder(minutes, Num.multiply(24, 60)) === 0
			? plural(Num.divideUnsafe(minutes, Num.multiply(24, 60)), "day")
			: plural(Math.floor(Num.divideUnsafe(minutes, 60)), "hour")

type Window = { readonly startTime: string; readonly endTime: string }

/** Why the scan would run out of time, and the narrower window that would not. */
export const spanBudgetMessage = (
	scan: AttributeScan,
	estimatedSpans: number,
	window: Window | undefined,
	budget = budgetFor(scan),
): string => {
	const who =
		scan.services === undefined
			? "across every service"
			: `for ${Arr.join(
					Arr.map(scan.services, (s) => `\`${s}\``),
					", ",
				)}`
	const minutes = Option.getOrUndefined(
		Option.map(Option.fromUndefinedOr(window), (window) =>
			Num.round(
				Num.divideUnsafe(Num.subtract(toMs(window.endTime), toMs(window.startTime)), 60_000),
				0,
			),
		),
	)
	const narrower =
		window === undefined || minutes === undefined
			? "Narrow the window to a few minutes"
			: scan.literalWindow
				? `Narrow the query's Timestamp bounds to ${describeMinutes(minutes)} or less (from '${window.startTime}')`
				: `Narrow the window to ${describeMinutes(minutes)} or less (start_time='${window.startTime}', end_time='${window.endTime}')`
	return (
		`${
			`Not run: ${scan.startTime} to ${scan.endTime} holds about ${compact(estimatedSpans)} spans ${who}, and ` +
			(scan.valueSearch ? "searching inside attribute values " : "reading span attributes ") +
			`gets through about ${compact(budget)} before run_sql's 10-second limit. ${narrower}`
		}${scan.services === undefined ? ", or filter on `ServiceName = '...'`" : ""}` +
		". Rollups answer most counts without reading attributes: service_endpoint_details_hourly (per HTTP route and status), " +
		"service_operations_hourly (per span name), trace_list_mv (one root span per trace, with HttpRoute/HttpMethod/HttpStatusCode but no SpanAttributes, ResourceAttributes or ParentSpanId), " +
		"ai_trace_index (agent spans), attribute_values_hourly (which values a key takes)."
	)
}

export interface SpanBudgetCheck {
	readonly estimatedSpans: number
	/** Present when the scan is over budget: the message to fail with, and a window that fits. */
	readonly refusal?: { readonly message: string; readonly window: Window | undefined }
}

/** Sizes the scan from `service_usage`; fails open (undefined) when the estimate cannot be read. */
export const checkAttributeScanBudget = Effect.fn("McpRunSql.checkAttributeScanBudget")(function* (
	scan: AttributeScan,
) {
	const rows = yield* withTenantExecutor(
		Effect.gen(function* () {
			const executor = yield* WarehouseExecutor
			return yield* executor.compiledQuery(
				CH.compile(
					CH.traceSpanVolumeByServiceQuery(),
					{ orgId: executor.orgId, startTime: scan.startTime, endTime: scan.endTime },
					{ rowSchema: CH.traceSpanVolumeRowSchema },
				),
				{ profile: "list", context: "runSqlSpanEstimate" },
			)
		}),
	).pipe(
		Effect.catch((error) =>
			Effect.as(
				Effect.annotateCurrentSpan("maple.mcp.run_sql.span_estimate_error", error._tag),
				undefined,
			),
		),
	)
	if (rows === undefined) return undefined
	const budget = budgetFor(scan)
	const verdict = rawBreakdownSpanVerdict(
		rows,
		scan.services === undefined ? {} : { serviceNames: scan.services },
		{ startMs: toMs(scan.startTime), endMs: toMs(scan.endTime) },
		budget,
	)
	yield* Effect.annotateCurrentSpan({
		"maple.mcp.run_sql.estimated_spans": verdict.estimatedSpans,
		"maple.mcp.run_sql.span_budget": budget,
		"maple.mcp.run_sql.span_budget_exceeded": verdict.exceeded !== undefined,
	})
	if (verdict.exceeded === undefined)
		return { estimatedSpans: verdict.estimatedSpans } satisfies SpanBudgetCheck
	const window = fittingWindow(scan, verdict.estimatedSpans, budget)
	return {
		estimatedSpans: verdict.estimatedSpans,
		refusal: { message: spanBudgetMessage(scan, verdict.estimatedSpans, window, budget), window },
	} satisfies SpanBudgetCheck
})
