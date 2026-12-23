import {
	MAX_DISCOVERY_RANGE_SECONDS,
	MAX_LIST_RANGE_SECONDS,
	MAX_LOG_PATTERN_RANGE_SECONDS,
	MAX_PRODUCT_EVENTS_BREAKDOWN_RANGE_SECONDS,
	parseWarehouseDateTime,
	warehouseDateTime,
	type WarehouseDateTime,
} from "@maple/query-engine"
import { Number as Num, DateTime, Option, Record as Rec, String as Str } from "effect"

// Tool-facing caps, expressed in hours to match `ResolveTimeRangeOptions`. The
// underlying values live in `@maple/query-engine`'s limits module so the MCP
// surface, the v2 API, and the query engine itself can't drift apart.

/** Raw-row search tools (traces, logs, sessions, slow traces, top operations). */
export const MCP_SEARCH_MAX_HOURS = Num.divideUnsafe(MAX_LIST_RANGE_SECONDS, 3600)
/** Rollup-backed discovery tools (metric listing, attribute exploration). */
export const MCP_DISCOVERY_MAX_HOURS = Num.divideUnsafe(MAX_DISCOVERY_RANGE_SECONDS, 3600)
/** Product-event tools (events, funnels, paths): a quarter, as the engine allows a breakdown over them. */
export const MCP_PRODUCT_EVENTS_MAX_HOURS = Num.divideUnsafe(MAX_PRODUCT_EVENTS_BREAKDOWN_RANGE_SECONDS, 3600)
/** Log-pattern clustering — scans raw message bodies. */
export const MCP_LOG_PATTERN_MAX_HOURS = Num.divideUnsafe(MAX_LOG_PATTERN_RANGE_SECONDS, 3600)

const DEFAULT_HOURS = 6

/** Milliseconds per unit of a relative time or lookback, by the unit's first letter. */
export const RELATIVE_UNITS_MS: Rec.ReadonlyRecord<string, number> = {
	m: 60_000,
	h: 3_600_000,
	d: 86_400_000,
	w: 604_800_000,
}

/** Unit spellings a relative time or lookback takes; the first letter keys {@link RELATIVE_UNITS_MS}. */
export const RELATIVE_UNIT_PATTERN = "m|min|mins|minutes?|h|hr|hrs|hours?|d|days?|w|weeks?"

/** Longest lookback read from a relative value: past it the window is a typo, not a request. */
export const MAX_LOOKBACK_MS = Num.multiply(400, 86_400_000)

const RELATIVE_TIME = new RegExp(
	`^(?:now|(?:(?:now)?\\s*-\\s*)?(\\d{1,6})\\s*(${RELATIVE_UNIT_PATTERN})(?:\\s+ago)?)$`,
	"i",
)

/**
 * A window bound relative to `nowMs`, in epoch ms: `now`, or an offset back from it (`-15m`,
 * `-6h`, `-7d`, `-2w`, also `now-6h`, `6h` and `6h ago`). Undefined for anything else, a future
 * offset included.
 */
export const relativeTimeMs = (value: string, nowMs: number): number | undefined => {
	const match = RELATIVE_TIME.exec(Str.trim(value))
	if (match === null) return undefined
	if (match[1] === undefined) return nowMs
	const unit = Rec.get(RELATIVE_UNITS_MS, Str.toLowerCase(Str.slice(0, 1)(match[2] ?? "")))
	const ms = Num.multiply(
		Number(match[1]),
		Option.getOrElse(unit, () => Number.NaN),
	)
	return ms <= MAX_LOOKBACK_MS ? Num.subtract(nowMs, ms) : undefined
}

export interface ResolveTimeRangeOptions {
	/** Default window when the agent supplies neither bound. Defaults to 6h. */
	readonly defaultHours?: number
	/** Maximum allowed window. A wider agent-supplied range is reported as `exceeded`. */
	readonly maxHours?: number
}

export interface ResolvedTimeRange {
	readonly st: WarehouseDateTime
	readonly et: WarehouseDateTime
	/** True when the agent-supplied range is wider than `maxHours`. */
	readonly exceeded: boolean
	/** The `maxHours` cap that applies (if any). Included so callers can surface it. */
	readonly maxHours: number | undefined
	/** Width of the resolved window in hours. */
	readonly requestedHours: number
}

/**
 * Resolves the time range for an MCP tool call, falling back to a default window
 * for bounds the agent didn't supply.
 *
 * Both bounds are {@link WarehouseDateTime}, so this function has no parsing to
 * do and no malformed case to handle: `P.timeWindow` decoded and
 * canonicalized them at the tool's parameter boundary, or the call didn't
 * typecheck. That is the whole reason the brand exists — a tool cannot reach
 * this function with a raw string it forgot to validate.
 *
 * When `maxHours` is set and the resolved window is wider, the range is returned
 * *unchanged* with `exceeded: true`. Tool windows go through {@link resolveWindow},
 * which clamps against the server clock and reports every adjustment.
 *
 * Back-compat: the third arg also accepts a bare number (treated as `defaultHours`).
 */
export function resolveTimeRange(
	startTime: WarehouseDateTime | undefined,
	endTime: WarehouseDateTime | undefined,
	opts: ResolveTimeRangeOptions | number = {},
): ResolvedTimeRange {
	const { defaultHours = DEFAULT_HOURS, maxHours } =
		typeof opts === "number" ? { defaultHours: opts, maxHours: undefined } : opts

	const et = endTime ?? warehouseDateTime(DateTime.nowUnsafe().epochMilliseconds)
	const st =
		startTime ??
		warehouseDateTime(Num.subtract(parseWarehouseDateTime(et), Num.multiply(defaultHours, 3_600_000)))

	const requestedHours = Num.divideUnsafe(
		Num.subtract(parseWarehouseDateTime(et), parseWarehouseDateTime(st)),
		3_600_000,
	)

	const exceeded = maxHours !== undefined && maxHours > 0 && requestedHours > maxHours

	return { st, et, exceeded, maxHours, requestedHours }
}

const formatHours = (hours: number): string => {
	const rounded = Num.divideUnsafe(Num.round(Num.multiply(hours, 10), 0), 10)
	if (rounded >= 24 && Num.remainder(rounded, 24) === 0) {
		const days = Num.divideUnsafe(rounded, 24)
		return `${days} day${days === 1 ? "" : "s"}`
	}
	return `${rounded} hour${rounded === 1 ? "" : "s"}`
}

/** Clock skew tolerated on a future end_time before it earns a notice (it is clamped either way). */
const FUTURE_END_TOLERANCE_MS = 60_000
/**
 * How far ahead of the server clock a start_time may be and still read as "just now": agents
 * round up or run a skewed clock by minutes. A timezone mistake is an hour or more off.
 */
const FUTURE_START_TOLERANCE_MS = Num.multiply(15, 60_000)
/** Windows narrower than this get a warning: a near-empty window reads like "nothing happened". */
const SHORT_WINDOW_MS = 60_000

export type WindowResolution =
	| {
			readonly _tag: "Resolved"
			readonly st: WarehouseDateTime
			readonly et: WarehouseDateTime
			readonly now: WarehouseDateTime
			/** How the window differs from what was asked, for the model to read. */
			readonly notices: ReadonlyArray<string>
	  }
	| { readonly _tag: "Rejected"; readonly message: string }

/**
 * The window a time-windowed tool queries, relative to the server clock `nowMs`. A future
 * end_time clamps to now, a start_time up to 15 minutes ahead reads the last 15 minutes (a later
 * one is rejected), and a window over `maxHours` keeps end_time and moves start_time forward.
 * Every adjustment returns a notice.
 */
export function resolveWindow(
	startTime: WarehouseDateTime | undefined,
	endTime: WarehouseDateTime | undefined,
	spec: ResolveTimeRangeOptions & { readonly tool: string },
	nowMs: number,
): WindowResolution {
	const now = warehouseDateTime(nowMs)
	const notices: Array<string> = []
	const askedStartMs = Option.getOrUndefined(
		Option.map(Option.fromUndefinedOr(startTime), parseWarehouseDateTime),
	)
	if (askedStartMs !== undefined && Num.subtract(askedStartMs, nowMs) > FUTURE_START_TOLERANCE_MS) {
		return {
			_tag: "Rejected",
			message: `start_time (${startTime}) is not in the past: server now is ${now} UTC. Times are UTC; convert local times before querying.`,
		}
	}
	const aheadOfNow = askedStartMs !== undefined && askedStartMs >= nowMs
	const start = aheadOfNow ? warehouseDateTime(Num.subtract(nowMs, FUTURE_START_TOLERANCE_MS)) : startTime
	if (aheadOfNow) {
		notices.push(
			`start_time ${startTime} is ahead of server now (${now} UTC); read the last 15 minutes instead (from ${start}). Times are UTC.`,
		)
	}
	let endMs = endTime === undefined ? nowMs : parseWarehouseDateTime(endTime)
	if (endTime !== undefined && endMs > nowMs) {
		if (Num.subtract(endMs, nowMs) > FUTURE_END_TOLERANCE_MS) {
			notices.push(
				`end_time ${endTime} is in the future; clamped to server now (${now} UTC). Times are UTC.`,
			)
		}
		endMs = nowMs
	}
	const et = warehouseDateTime(endMs)
	let st =
		start ??
		warehouseDateTime(Num.subtract(endMs, Num.multiply(spec.defaultHours ?? DEFAULT_HOURS, 3_600_000)))
	const widthMs = Num.subtract(endMs, parseWarehouseDateTime(st))
	if (widthMs <= 0) {
		const clamped = endTime !== undefined && et !== endTime ? " (end_time was clamped to server now)" : ""
		return {
			_tag: "Rejected",
			message: `start_time (${st}) is ${widthMs === 0 ? "equal to" : "after"} end_time (${et})${clamped}.`,
		}
	}
	const { maxHours } = spec
	if (maxHours !== undefined && maxHours > 0 && widthMs > Num.multiply(maxHours, 3_600_000)) {
		st = warehouseDateTime(Num.subtract(endMs, Num.multiply(maxHours, 3_600_000)))
		notices.push(
			`Requested ${formatHours(Num.divideUnsafe(widthMs, 3_600_000))}, but \`${spec.tool}\` covers at most ${formatHours(maxHours)}: start_time moved to ${st}, end_time kept. Query the earlier part with a separate call.`,
		)
	} else if (widthMs < SHORT_WINDOW_MS) {
		notices.push(
			`The window is only ${Num.round(Num.divideUnsafe(widthMs, 1000), 0)}s wide (${st} to ${et}); an empty result here does not mean nothing happened. Times are UTC.`,
		)
	}
	return { _tag: "Resolved", st, et, now, notices }
}

/** An hour of logs on each side of a span or trace: they are written around it, and clocks differ. */
const LOG_WINDOW_PAD_MS = 3_600_000

/** `search_logs` bounds around a span or trace, whose own age can be past that tool's default window. */
export const logWindowAround = (startTime: string, durationMs: number) => {
	const startMs = parseWarehouseDateTime(startTime)
	return {
		start_time: warehouseDateTime(Num.subtract(startMs, LOG_WINDOW_PAD_MS)),
		end_time: warehouseDateTime(Num.sum(Num.sum(startMs, durationMs), LOG_WINDOW_PAD_MS)),
	}
}
