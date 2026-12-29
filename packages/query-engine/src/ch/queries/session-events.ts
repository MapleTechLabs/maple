// Typed Session Event Queries
//
// DSL-based queries over the session_events datasource — the distilled,
// structured event stream (navigation/click/input/console/network/error)
// captured client-side by the @maple-dev/browser SDK. Powers the in-session search
// + transcript surfaced to humans (replay panels) and agents (MCP tools).
//
// Plain MergeTree, immutable append; no ReplacingMergeTree dedup needed.

import type { DateTime } from "effect"
import * as CH from "@maple-dev/effect-orm/expr"
import { param } from "@maple-dev/effect-orm/clickhouse"
import {
	from,
	fromQuery,
	type CHQuery,
	type ColumnAccessor,
	type InferOutput,
} from "@maple-dev/effect-orm/clickhouse"
import * as Datasources from "@maple/domain/tinybird/datasources"
import { likeContains } from "../like"
import { orgIdParam } from "../tables"

// The builder's `count`, which knows the result is a `UInt64` — a local
// `compileFnCall` copy shadowed it and decoded nothing.
const count = CH.count

// (OrgId, SessionId) is the sort-key prefix, so this is a contiguous range
// scan. Timestamp + Seq give a stable playback/reading order.
//
// session_events is PARTITION BY toDate(Timestamp) with a 30-day TTL; without a
// Timestamp predicate ClickHouse reads the primary index of every daily
// partition. The optional startTime/endTime bounds (the session's time window)
// prune to the 1-2 partitions the session spans. Omit to scan all.

export interface SessionTranscriptOpts {
	/** Restrict to these event types (navigation/click/input/console/network/error). */
	types?: readonly string[] | undefined
	/** Only events that occurred under this trace id. */
	traceId?: string | undefined
	/** Only "things that went wrong": error events, console errors, and failed (>=400) requests. */
	errorsOnly?: boolean | undefined
	/** Optional session time window — prunes daily partitions. Omit to scan all. */
	startTime?: DateTime.Utc
	endTime?: DateTime.Utc
	/** Page from the session's end instead of its start: rows come newest first, for the caller to reverse. */
	newestFirst?: boolean
	/** Page size. Transcripts are unbounded otherwise — always cap for agents. */
	limit?: number | undefined
	offset?: number | undefined
}

export function sessionTranscriptQuery(opts: SessionTranscriptOpts = {}) {
	const order = opts.newestFirst ? "desc" : "asc"
	return from(Datasources.sessionEvents)
		.select(($) => ({
			timestamp: $.Timestamp,
			seq: $.Seq,
			type: $.Type,
			url: $.Url,
			traceId: $.TraceId,
			level: $.Level,
			message: $.Message,
			targetSelector: $.TargetSelector,
			targetText: $.TargetText,
			netMethod: $.NetMethod,
			netUrl: $.NetUrl,
			netStatus: $.NetStatus,
			netDurationMs: $.NetDurationMs,
			errorStack: $.ErrorStack,
			// Custom events (`track(name, props)`) carry the name in Message and the
			// props here, so without this column a product event reads as a bare
			// label with nothing attached.
			attributes: CH.toJSONString($.Attributes),
		}))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			$.SessionId.eq(param.string("sessionId")),
			CH.when(opts.startTime, (v: DateTime.Utc) => $.Timestamp.gte(v)),
			CH.when(opts.endTime, (v: DateTime.Utc) => $.Timestamp.lte(v)),
			opts.types && opts.types.length > 0 ? CH.inList($.Type, opts.types) : undefined,
			CH.when(opts.traceId, (v: string) => $.TraceId.eq(v)),
			CH.whenTrue(opts.errorsOnly, () =>
				$.Type.eq("error")
					.or($.Type.eq("console").and($.Level.eq("error")))
					.or($.Type.eq("network").and($.NetStatus.gte(400))),
			),
		])
		.orderBy(["timestamp", order], ["seq", order])
		.limit(opts.limit ?? 100)
		.offset(opts.offset ?? 0)
		.format("JSON")
}

// Row-level filters are ANDed on one event (`sessionHasError` is about the session), so
// callers pass a coherent predicate set (e.g. type="network" + minStatus=500, or
// messageSearch="…"). Returns one row per matching session with the match count: an UNFORMATTED grouped builder used as
// an INNER JOIN by `sessionReplaysListQuery` to refine the (session_replays)
// session list by what happened inside each session. Binds the same
// orgId/startTime/endTime params as the list query (same pattern as
// `sessionActivityAggregateQuery`), so they resolve to one window when compiled
// together. No limit/offset/format — those belong to the outer list query.

export interface SessionEventMatchOpts {
	type?: string | undefined
	level?: string | undefined
	/** Network status >= this (e.g. 500 for server errors). */
	minStatus?: number | undefined
	/** Substring match on the event URL (page or request). */
	urlSearch?: string | undefined
	/** Substring match on console/error message text. */
	messageSearch?: string | undefined
	traceId?: string | undefined
	/** Only sessions that also recorded an error, in any event: not necessarily the matching one. */
	sessionHasError?: boolean | undefined
}

type SessionEventColumns = ColumnAccessor<typeof Datasources.sessionEvents.columns>

const eventPredicates = ($: SessionEventColumns, opts: SessionEventMatchOpts) => [
	CH.when(opts.type, (v: string) => $.Type.eq(v)),
	CH.when(opts.level, (v: string) => $.Level.eq(v)),
	CH.when(opts.minStatus, (v: number) => $.NetStatus.gte(v)),
	CH.when(opts.urlSearch, (v: string) => $.Url.ilike(likeContains(v)).or($.NetUrl.ilike(likeContains(v)))),
	CH.when(opts.messageSearch, (v: string) => $.Message.ilike(likeContains(v))),
	CH.when(opts.traceId, (v: string) => $.TraceId.eq(v)),
]

/**
 * `errorEventCount` counts the error events read: the matching ones, or with `sessionHasError`
 * every one the session recorded, since that reads the errors beside the matches in one scan.
 */
export function sessionEventMatchQuery(opts: SessionEventMatchOpts) {
	const counts = ($: SessionEventColumns) => {
		const matches = opts.sessionHasError ? CH.and(...eventPredicates($, opts)) : undefined
		return {
			matchCount: matches === undefined ? count() : CH.countIf(matches),
			errorEventCount: CH.countIf($.Type.eq("error")),
		}
	}
	return from(Datasources.sessionEvents)
		.select(($) => ({ sessionId: $.SessionId, ...counts($) }))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			$.Timestamp.gte(param.dateTime("startTime")),
			$.Timestamp.lte(param.dateTime("endTime")),
			...(opts.sessionHasError
				? [CH.and(...eventPredicates($, opts))?.or($.Type.eq("error")) ?? $.Type.eq("error")]
				: eventPredicates($, opts)),
		])
		.groupBy("sessionId")
		.having(($) => {
			const { matchCount, errorEventCount } = counts($)
			return opts.sessionHasError ? [matchCount.gt(0), errorEventCount.gt(0)] : []
		})
}

// A session's wall-clock duration overstates engagement: a 30s interaction left
// open in a background tab for 45 minutes reports 45:00. We approximate *active*
// time from `session_events` — the distilled semantic stream (click / nav /
// input / console / network / error) — by walking consecutive events per
// session (ordered by Timestamp, Seq) and measuring the gap to the previous one:
//
//   activeTimeMs = Σ gap where 0 < gap ≤ IDLE_GAP_THRESHOLD_MS  (engaged)
//   idleTimeMs   = Σ gap where gap > IDLE_GAP_THRESHOLD_MS       (idle stretch)
//
// (active + idle ≈ last − first event timestamp; both ≤ wall-clock DurationMs.)
//
// The first event of each session has no predecessor — `lagInFrame`'s default is
// the row's own Timestamp, so its gap is 0 and counts as neither active nor idle.
//
// IDLE_GAP_THRESHOLD_MS is deliberately larger than the rrweb player's 2s idle
// threshold (replay-meta.ts): `session_events` are sparse semantic events
// (no continuous mouse-move samples), so a 2s threshold would flag nearly every
// gap as idle. 15s is a heuristic — tune if it proves too coarse/fine.

/** Gaps longer than this (ms) between distilled events count as idle, not active. */
export const IDLE_GAP_THRESHOLD_MS = 15_000

export interface SessionActivityOpts {
	/** Optional session time window — prunes daily partitions. Omit to scan all. */
	startTime?: DateTime.Utc
	endTime?: DateTime.Utc
}

// Per-event gap (ms) to the previous distilled event in the same session.
// dateTime64(9) subtraction via nanos, matching the metrics rate query's
// lagInFrame pattern. Shared by the single-session and aggregate variants.
function sessionGapSelect($: ColumnAccessor<typeof Datasources.sessionEvents.columns>) {
	const onePrecedingFrame = CH.windowSpec({
		partitionBy: [$.SessionId],
		orderBy: [
			[$.Timestamp, "asc"],
			[$.Seq, "asc"],
		],
		frame: CH.rowsBetween(CH.preceding(1), CH.currentRow),
	})
	const previousTimestamp = CH.over(CH.lagInFrame($.Timestamp, 1, $.Timestamp), onePrecedingFrame)
	return {
		sessionId: $.SessionId,
		gapMs: CH.toFloat64(
			CH.toUnixTimestamp64Nano($.Timestamp).sub(CH.toUnixTimestamp64Nano(previousTimestamp)),
		).div(1_000_000),
	}
}

function sessionGaps() {
	return from(Datasources.sessionEvents).select(sessionGapSelect)
}

/** The per-event gap query, whatever params its WHERE binds. */
type SessionGaps<P> = CHQuery<
	typeof Datasources.sessionEvents.columns,
	InferOutput<ReturnType<typeof sessionGapSelect>>,
	{},
	undefined,
	P
>

// Aggregate per-session gaps into active / idle totals. Generic over the inner
// gap subquery so both variants share the threshold split.
function activeIdleAggregate<P>(inner: SessionGaps<P>) {
	return fromQuery(inner, "g")
		.select(($) => ({
			sessionId: $.sessionId,
			activeTimeMs: CH.sumIf($.gapMs, $.gapMs.gt(0).and($.gapMs.lte(IDLE_GAP_THRESHOLD_MS))),
			idleTimeMs: CH.sumIf($.gapMs, $.gapMs.gt(IDLE_GAP_THRESHOLD_MS)),
			eventCount: count(),
		}))
		.groupBy("sessionId")
}

// Single session (detail page + MCP get_session_traces). Binds `sessionId` as a
// param; optional startTime/endTime hints prune daily partitions.
export function sessionActivityQuery(opts: SessionActivityOpts = {}) {
	const gaps = sessionGaps().where(($) => [
		$.OrgId.eq(orgIdParam),
		$.SessionId.eq(param.string("sessionId")),
		CH.when(opts.startTime, (v: DateTime.Utc) => $.Timestamp.gte(v)),
		CH.when(opts.endTime, (v: DateTime.Utc) => $.Timestamp.lte(v)),
	])
	return activeIdleAggregate(gaps).limit(1).format("JSON")
}

// Every session in the org + time window, keyed by sessionId. Returned as an
// unformatted builder so the replays list query can LEFT JOIN it to filter by
// active time. Binds the same `startTime`/`endTime` params as the list query, so
// they resolve to the same window when compiled together.
export function sessionActivityAggregateQuery() {
	const gaps = sessionGaps().where(($) => [
		$.OrgId.eq(orgIdParam),
		$.Timestamp.gte(param.dateTime("startTime")),
		$.Timestamp.lte(param.dateTime("endTime")),
	])
	return activeIdleAggregate(gaps)
}
