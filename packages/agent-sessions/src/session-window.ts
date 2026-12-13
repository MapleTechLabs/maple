import { formatWarehouseDateTime, parseWarehouseDateTime } from "@maple/query-engine/datetime"
import { MAPLE_AI_TRACE_SESSION_PREFIX, traceSessionTraceId } from "@maple/domain/gen-ai"
import { Number as Num, String as Str } from "effect"

// The bounds a link carries are the session's own — see `sessionLinkWindow` —
// so the pad covers only what a whole-second warehouse window rounds off and
// the clock skew between the services one trace crosses.
const WINDOW_PADDING_MS = 60_000

// A list row's bounds are the extent of the session's AGENT spans until its
// details land (see `ListAiSessionDetailsResponse`), and a trace's other spans
// lie outside that: measured over two days of production, the first span leads
// the first agent span by at most 0.1s and the last span trails the last agent
// span by at most ten minutes. An hour contains both with room to spare — the
// same pad the details fan-out reads with — and only the rows whose details
// have not landed pay it.
const UNDETAILED_PADDING_MS = Num.multiply(60, 60_000)

/** What a list row's bounds are widened by before they bound a read: the hour
 *  that covers the row's agent-only extent plus the minute every link pads. The
 *  page pays it in two steps (`sessionLinkWindow` then `resolveWindow`); a
 *  caller holding a row outright pays it in one, through
 *  {@link padSessionWindow}. */
const SESSION_ROW_PADDING_MS = Num.sum(UNDETAILED_PADDING_MS, WINDOW_PADDING_MS)

export interface SessionWindow {
	readonly startTime: string
	readonly endTime: string
}

/**
 * The warehouse window for one session, from the `t`/`end` hints the list row
 * carried. The two hints are validated independently: an unusable `end` degrades
 * to the start-only window rather than discarding a good `t`.
 *
 * `undefined` when there is no usable `t`, and the caller then asks for the
 * session without a window at all. Guessing a look-back was worse on both
 * counts: it read a range that need not contain the session — the page then
 * claimed it had no spans — while still scanning days of partitions. The
 * endpoint resolves an unwindowed session by id across retention instead, and
 * the page stamps the bounds it gets back into the URL, so a link only pays
 * that once.
 */
export function resolveWindow(t: string | undefined, end: string | undefined): SessionWindow | undefined {
	const startHint = t === undefined ? Number.NaN : parseWarehouseDateTime(t)
	if (Number.isNaN(startHint)) return undefined

	// A link carrying only `t` (copied from a trace, say) still narrows the read:
	// the session started there, so pad around that instant alone.
	const endHint = end === undefined ? Number.NaN : parseWarehouseDateTime(end)
	const endMs = Number.isNaN(endHint) ? startHint : endHint

	return {
		startTime: formatWarehouseDateTime(Num.subtract(startHint, WINDOW_PADDING_MS)),
		endTime: formatWarehouseDateTime(Num.sum(endMs, WINDOW_PADDING_MS)),
	}
}

/**
 * The `t`/`end` a list row's link carries: the row's bounds, widened by an hour
 * when they are still the agent spans' extent rather than the session's.
 */
export function sessionLinkWindow(row: {
	readonly startTime: string
	readonly endTime: string
	readonly hasDetails?: boolean
}): { t: string; end: string } {
	if (row.hasDetails === true) return { t: row.startTime, end: row.endTime }
	return {
		t: formatWarehouseDateTime(
			Num.subtract(parseWarehouseDateTime(row.startTime), UNDETAILED_PADDING_MS),
		),
		end: formatWarehouseDateTime(Num.sum(parseWarehouseDateTime(row.endTime), UNDETAILED_PADDING_MS)),
	}
}

/**
 * A list row's bounds as the window a span read takes, padded exactly as the
 * page pads the same row. Both `aiSessionSpansQuery` levels bound on
 * `Timestamp`, so a verbatim row — the extent of its AGENT spans — drops the
 * app spans around them, and a session read that way counts fewer spans,
 * services and failures than the page shows for it.
 *
 * Takes epoch milliseconds because both callers have already parsed the pair
 * they hand over; passing the same instant twice pads around that instant.
 */
export function padSessionWindow(startMs: number, endMs: number): SessionWindow {
	return {
		startTime: formatWarehouseDateTime(Num.subtract(startMs, SESSION_ROW_PADDING_MS)),
		endTime: formatWarehouseDateTime(Num.sum(endMs, SESSION_ROW_PADDING_MS)),
	}
}

/** Everything but the detail page's own params, so Back lands on the list the
 *  reader left: same time range, same filters. Mirrors the trace page's `listQueryOf`
 *  (apps/web/src/page/traces/detail/list-query.ts), including reading the raw `searchStr`: the
 *  list owns its search schema, and re-encoding it through the detail route's would drop it. */
export function buildBackToSessionsHref(searchStr: string): string {
	const params = new URLSearchParams(searchStr)
	params.delete("t")
	params.delete("end")
	params.delete("trace")
	params.delete("span")
	const nextSearch = params.toString()
	return nextSearch ? `/agent-sessions?${nextSearch}` : "/agent-sessions"
}

/** Session ids belong to the framework that wrote them, and the long ones carry
 *  their entropy at both ends — `slice(0, 8)` of a `wrun_01KZ…` id renders the
 *  word "wrun_01K", which identifies nothing. */
const BREADCRUMB_ID_MAX_CHARS = 24

export function breadcrumbSessionId(sessionId: string): string {
	if (sessionId.length <= BREADCRUMB_ID_MAX_CHARS) return sessionId
	return `${Str.slice(0, 9)(sessionId)}…${Str.slice(-4)(sessionId)}`
}

/** How much of a synthesized id's trace id a row shows — enough to match against
 *  a trace id the reader has in hand, short enough not to read as noise. */
const TRACE_SESSION_ID_CHARS = 12

/**
 * A session id as the list should show it.
 *
 * A vendor's own id is the reader's vocabulary and stays whole. A synthesized
 * `trace:<32 hex>` id is Maple's, and the tail of it identifies nothing — the
 * row shows the head, and the full id stays on the element's title and in the
 * URL.
 */
export function sessionRowId(sessionId: string): string {
	const { kind, short } = sessionRowIdParts(sessionId)
	return kind === "trace" ? `${MAPLE_AI_TRACE_SESSION_PREFIX}${short}` : short
}

/**
 * `sessionRowId` for a row with room to say what kind of id it shows: the
 * session key a framework reported, or — for a framework with no session key —
 * the one trace the session is. `id` is the whole of it, for a tooltip; `short`
 * is what the row prints, without the `trace:` prefix the label replaces.
 */
export function sessionRowIdParts(sessionId: string): {
	kind: "session" | "trace"
	id: string
	short: string
} {
	const traceId = traceSessionTraceId(sessionId)
	if (traceId === undefined) return { kind: "session", id: sessionId, short: sessionId }
	return { kind: "trace", id: traceId, short: `${Str.slice(0, TRACE_SESSION_ID_CHARS)(traceId)}…` }
}
