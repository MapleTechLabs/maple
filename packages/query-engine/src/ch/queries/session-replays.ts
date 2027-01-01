// Typed Session Replay Queries
//
// DSL-based queries over the session_replays (metadata) and
// session_replay_events (rrweb event payloads) datasources.
//
// `session_replays` is a ReplacingMergeTree(Version): the @maple-dev/browser SDK
// writes a partial row at session start (Version=1) and a complete row at
// session end (Version=2). Reads can see both rows before a background merge
// collapses them, so every query that surfaces a session GROUPs BY SessionId
// and finalizes each field with argMax(field, Version) — this picks the latest
// version and is correct even with un-merged duplicates.
//
// Filters in WHERE only use version-invariant fields (browser/country/device/
// service/url/startTime, which are identical across both rows) plus the
// monotonic ErrorCount via `hasErrors` (true-only — see listSessionReplays).
// Stale-prone post-aggregation predicates (e.g. exact Status) are deliberately
// not exposed as SQL filters since the DSL has no HAVING clause.

import { DateTime, Array as Arr, Option } from "effect"
import * as CH from "@maple-dev/effect-orm/expr"
import { compileFnCallCond } from "@maple-dev/effect-orm/clickhouse"
import * as T from "@maple-dev/effect-orm/clickhouse"
import { inSubquery, param } from "@maple-dev/effect-orm/clickhouse"
import {
	from,
	fromQuery,
	type ColumnAccessor,
	type CHQuery,
	type ColumnDefs,
	type NullableColumnDefs,
	type OutputToColumnDefs,
} from "@maple-dev/effect-orm/clickhouse"
import { unionAll, type CHUnionQuery } from "@maple-dev/effect-orm/clickhouse"
import { SESSION_LIVE_WINDOW_SECONDS, type SessionTag } from "@maple/domain/query-engine"
import { DEFAULT_RETENTION_DAYS } from "@maple/domain/retention"
import * as Datasources from "@maple/domain/tinybird/datasources"
import { likeContains } from "../like"
import { inTraces, orgIdParam, utcSecondsParam, utcTraceWindow } from "../tables"
import { sessionActivityAggregateQuery, sessionEventMatchQuery } from "./session-events"
import { sessionQualityExpr, sessionTagFacet, taggedSessionIds } from "./session-tags"
import { finiteOrZero } from "./format"
import { ROOT_SPAN_ATTR_KEYS, type FacetOutput } from "./query-helpers"

// argMax(value, ordering) — finalize a ReplacingMergeTree column to its latest
// version. The builder's own, which keeps the value's type: this file finalizes
// twenty-three columns that way, and a local untyped copy meant the whole
// session-replay list decoded nothing.

// has(array, element) — array membership as a WHERE condition (CH returns
// UInt8; non-zero is truthy).
const argMax = CH.argMax

function has<T>(array: CH.Expr<ReadonlyArray<T>>, element: CH.Expr<T>): CH.Condition {
	return compileFnCallCond("has", array, element)
}

function arrayLength<T>(array: CH.Expr<ReadonlyArray<T>>): CH.Expr<number> {
	return CH.compileTypedFnCall("length", T.uint64.schema, array)
}

// floor / log2 / pow — plain numeric functions the DSL doesn't export, needed
// only by the duration histogram below. Declared here like argMax above.
function floor_(value: CH.Expr<number>): CH.Expr<number> {
	return CH.compileTypedFnCall("floor", T.float64.schema, value)
}

function log2(value: CH.Expr<number>): CH.Expr<number> {
	return CH.compileTypedFnCall("log2", T.float64.schema, value)
}

function pow(base: number, exponent: CH.Expr<number>): CH.Expr<number> {
	return CH.compileTypedFnCall("pow", T.float64.schema, CH.lit(base), exponent)
}

// greatest(value, floor) over a nullable numeric column — clamps and, since
// callers pair it with a `> 0` predicate that already excludes NULLs, narrows.
function greatestNonNull(value: CH.Expr<number | null>, floor: number): CH.Expr<number> {
	return CH.compileTypedFnCall("greatest", T.float64.schema, value, CH.lit(floor))
}

// assumeNotNull(x) — drops the Nullable wrapper for callers whose WHERE has
// already excluded NULLs.
function assumeNotNull<T>(value: CH.Expr<T | null>): CH.Expr<T> {
	// The `Nullable` wrapper goes away in SQL but the codec is left as-is: it
	// already accepts every non-null the column can produce, and narrowing it
	// would mean rebuilding a schema this function cannot see inside.
	return CH.compileTypedFnCall("assumeNotNull", CH.schemaOf<T>(value), value)
}

// Sessions that navigated to one page path inside the window.
//
// Reads `product_events`, not `session_events`: its sort key leads with
// (OrgId, Timestamp), so the window is a primary-index range, and `PagePath` was
// parsed at write time. `session_events` is sorted by SessionId, so the same
// predicate there scans every event of every session in the window's partitions
// and runs `path(Url)` on each (see `productEvents` in datasources.ts).
//
// Bounded by the list's own window, which bounds session *start*: a session that
// began just before `endTime` and reached the page after it is missed. For the
// usual "last N" windows `endTime` is now, so nothing is.
function pageVisitSessions(pagePath: string) {
	return from(Datasources.productEvents)
		.select(($) => ({ SessionId: $.SessionId }))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			$.Timestamp.gte(param.dateTime("startTime")),
			$.Timestamp.lte(param.dateTime("endTime")),
			$.Kind.eq("navigation"),
			$.PagePath.eq(pagePath),
		])
}

// Sessions carrying every tag in `tags`. SessionId is version-invariant, so this
// sits in WHERE like `pagePath`; the tags themselves are decided over the window's
// finalized rows inside the subquery.
function tagFilter(
	tags: ReadonlyArray<SessionTag> | undefined,
	$: ColumnAccessor<typeof Datasources.sessionReplays.columns>,
): CH.Condition | undefined {
	if (tags === undefined || tags.length === 0) return undefined
	return inSubquery(
		$.SessionId,
		taggedSessionIds(tags, ($$) => [
			$$.OrgId.eq(orgIdParam),
			$$.StartTime.gte(param.dateTime("startTime")),
			$$.StartTime.lte(param.dateTime("endTime")),
		]),
	)
}

// Sessions whose final length is in range, like `tagFilter`: a session keeps a row per heartbeat,
// so only its latest version says how long it was. One with no length yet matches no bound.
function lengthFilter(
	opts: Pick<SessionReplaysFacetsOpts, "durationMinMs" | "durationMaxMs">,
	$: ColumnAccessor<typeof Datasources.sessionReplays.columns>,
): CH.Condition | undefined {
	if (opts.durationMinMs === undefined && opts.durationMaxMs === undefined) return undefined
	const lengths = from(Datasources.sessionReplays)
		.select(($$) => ({ sessionId: $$.SessionId, durationMs: argMax($$.DurationMs, $$.Version) }))
		.where(($$) => [
			$$.OrgId.eq(orgIdParam),
			$$.StartTime.gte(param.dateTime("startTime")),
			$$.StartTime.lte(param.dateTime("endTime")),
		])
		.groupBy("sessionId")
	return inSubquery(
		$.SessionId,
		fromQuery(lengths, "l")
			.select(($$) => ({ SessionId: $$.sessionId }))
			.where(($$) => [
				Option.getOrUndefined(
					Option.map(Option.fromUndefinedOr(opts.durationMinMs), (min) => $$.durationMs.gte(min)),
				),
				Option.getOrUndefined(
					Option.map(Option.fromUndefinedOr(opts.durationMaxMs), (max) => $$.durationMs.lte(max)),
				),
			]),
	)
}

export interface SessionReplaysListOpts {
	serviceName?: string | undefined
	/** Any of these services: a namespace scope resolved to the services that emitted under it. */
	serviceNames?: ReadonlyArray<string>
	browser?: string | undefined
	country?: string | undefined
	deviceType?: string | undefined
	/** Exact match on the session's end-user id. */
	userId?: string | undefined
	/**
	 * Substring match (case-insensitive) on the identified user's name or email.
	 * Complements `userId`: the id is opaque and matched exactly, while the name
	 * and email are what a human types. Sessions recorded before `identify()`
	 * carry `''` in both columns and so never match — expected, not a bug.
	 */
	userSearch?: string | undefined
	/** Exact match on the identified group (company / team / tenant) name. */
	groupName?: string | undefined
	/** Exact match on the identified group's id; unlike the name, unique. */
	groupId?: string
	/**
	 * Exact match on the persistent visitor id. This is the join that walks from
	 * an anonymous marketing session to the signed-in product sessions of the
	 * same browser — the two have different SessionIds and often different
	 * ServiceNames, and only VisitorId links them.
	 */
	visitorId?: string | undefined
	/** When true, only sessions with at least one recorded error. */
	hasErrors?: boolean | undefined
	/** Substring match on the initial page URL. */
	search?: string
	/** Exact page path (no query/hash) the session navigated to at any point. */
	pagePath?: string
	/** Only sessions carrying every one of these tags (see session-tags.ts). */
	tags?: ReadonlyArray<SessionTag> | undefined
	/**
	 * Keyset cursor: the (StartTime, SessionId) of the last row of the previous
	 * page, matching this query's `ORDER BY startTime DESC, sessionId DESC`.
	 *
	 * The session id is the tie-break, and it is load-bearing rather than
	 * defensive: the SDK stamps `start_time` from a JS `Date`, so StartTime lands
	 * on millisecond boundaries and two sessions sharing one is ordinary at
	 * traffic. Without it a page boundary that fell inside such a tie would drop
	 * every session on the far side of it. `sessionId` is optional only for the
	 * v1 endpoint, whose cursor is a bare timestamp.
	 */
	cursor?: { startTime: DateTime.Utc; sessionId?: string }
	/** Min/max wall-clock duration (ms). Filters on the stored DurationMs; only
	 *  completed (Version=2) sessions carry it, so in-progress sessions are
	 *  excluded when either bound is set. */
	durationMinMs?: number | undefined
	durationMaxMs?: number | undefined
	/** Min/max active time (ms), computed from session_events gaps. Setting either
	 *  bound LEFT JOINs the per-session activity aggregate (the only path that
	 *  scans session_events — the default list never does). */
	activeTimeMinMs?: number | undefined
	activeTimeMaxMs?: number | undefined
	// Event refinement: narrow the list to sessions whose distilled `session_events`
	// match these predicates (INNER JOIN semi-join via `sessionEventMatchQuery`).
	// Setting any of these is what powers the `search_sessions` MCP tool's "by what
	// happened inside" filtering; when all are unset the query never touches
	// session_events (the web `listReplays` path is unchanged). `matchCount` on the
	// output is populated only when an event predicate is present.
	/** Event type: navigation / click / input / console / network / error. */
	eventType?: string | undefined
	/** Console/error level (e.g. "error", "warn"). */
	eventLevel?: string | undefined
	/** Match network events with status >= this (e.g. 500). */
	eventMinStatus?: number | undefined
	/** Substring match on the event URL (page or request). */
	eventUrlSearch?: string | undefined
	/** Substring match on console/error message text. */
	eventMessageSearch?: string | undefined
	/** Only sessions that observed this trace id in an event. */
	eventTraceId?: string | undefined
	/** With another event predicate: only sessions that also recorded an error event. */
	eventSessionHasError?: boolean | undefined
	limit?: number | undefined
	offset?: number | undefined
}

export interface SessionReplaysListOutput {
	readonly sessionId: string
	readonly startTime: DateTime.Utc
	readonly endTime: DateTime.Utc | null
	readonly durationMs: number | null
	readonly status: string
	/**
	 * Last heartbeat, or NULL on a session whose only row is the v1 start row.
	 *
	 * The pair (`status`, `lastActivityAt`) is what decides live-ness. `status`
	 * alone cannot: it only reaches `"ended"` if the tab lived long enough to
	 * send an unload row, so a killed tab, a crash or a slept phone leaves it
	 * `"active"` for the rest of the session's retention. Reading this column is
	 * also what recovers a duration for those sessions, whose `durationMs` stays
	 * NULL forever.
	 */
	readonly lastActivityAt: DateTime.Utc | null
	readonly userId: string
	// identify() identity (migration 0011). `''` when the session was never
	// identified — the list renders its existing session-id/host line in that case,
	// so pre-identify sessions are unaffected.
	readonly userName: string
	readonly userEmail: string
	readonly groupId: string
	readonly groupName: string
	/** Persistent per-browser id; equal across a visitor's marketing and app sessions. */
	readonly visitorId: string
	/** Acquisition source of the session, for scanning a visitor's history. */
	readonly utmSource: string
	readonly entryPath: string
	readonly urlInitial: string
	readonly browserName: string
	readonly osName: string
	readonly deviceType: string
	readonly country: string
	readonly serviceName: string
	readonly pageViews: number
	readonly clickCount: number
	readonly errorCount: number
	readonly traceCount: number
	/** The SDK's `maple.session.recorded` marker: `"true"`, `"false"`, or `""`
	 *  for sessions written before the SDK stamped it (absent map key). */
	readonly recorded: string
	/** Quality tier: one of `SESSION_QUALITY_TAGS`, decided by `sessionQualityExpr`. */
	readonly quality: string
	/** 1 when the visitor id was minted on this session's first page load. */
	readonly visitorIsNew: number
	/** Count of distilled events matching the event predicates. Present only when an
	 *  `event*` filter is set (the event INNER JOIN selects it); absent otherwise. */
	readonly matchCount?: number
	/** Recorded error events, for SDKs that leave `errorCount` 0. Present with `matchCount`: the
	 *  matching ones, or every one in the session with `eventSessionHasError`. */
	readonly errorEventCount?: number
}

// The finalized per-session rows before any post-aggregate predicate. The
// duration, active-time and event paths wrap it as the `s` subquery.
function sessionReplaysListBase(opts: SessionReplaysListOpts) {
	return from(Datasources.sessionReplays)
		.select(($) => ({
			sessionId: $.SessionId,
			startTime: argMax($.StartTime, $.Version),
			endTime: argMax($.EndTime, $.Version),
			durationMs: argMax($.DurationMs, $.Version),
			status: argMax($.Status, $.Version),
			// Heartbeat-refreshed, so it is the only column that can tell a session
			// that is open right now from one whose `Status` merely never got its
			// unload row. Every consumer of `status` needs it alongside.
			lastActivityAt: argMax($.LastActivityAt, $.Version),
			userId: argMax($.UserId, $.Version),
			// identify() writes these on every row version (see meta-row.ts) — the
			// ReplacingMergeTree replaces whole rows, so anything written on only one
			// version would be lost. argMax picks the latest, which is what a
			// mid-session identify() lands on.
			userName: argMax($.UserName, $.Version),
			userEmail: argMax($.UserEmail, $.Version),
			groupId: argMax($.GroupId, $.Version),
			groupName: argMax($.GroupName, $.Version),
			visitorId: argMax($.VisitorId, $.Version),
			utmSource: argMax($.UtmSource, $.Version),
			entryPath: argMax($.EntryPath, $.Version),
			urlInitial: argMax($.UrlInitial, $.Version),
			browserName: argMax($.BrowserName, $.Version),
			osName: argMax($.OsName, $.Version),
			deviceType: argMax($.DeviceType, $.Version),
			country: argMax($.Country, $.Version),
			serviceName: argMax($.ServiceName, $.Version),
			pageViews: argMax($.PageViews, $.Version),
			clickCount: argMax($.ClickCount, $.Version),
			errorCount: argMax($.ErrorCount, $.Version),
			traceCount: arrayLength(argMax($.TraceIds, $.Version)),
			// Lets the list mark metadata-only sessions instead of sending the
			// reader into a detail page with no recording. Reads out of the
			// already-selected resource map — no join against session_replay_events,
			// which would undo this query's partition pruning.
			recorded: argMax($.ResourceAttributes.get("maple.session.recorded"), $.Version),
			quality: sessionQualityExpr($),
			visitorIsNew: argMax($.VisitorIsNew, $.Version),
		}))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			$.StartTime.gte(param.dateTime("startTime")),
			$.StartTime.lte(param.dateTime("endTime")),
			CH.when(opts.serviceName, (v: string) => $.ServiceName.eq(v)),
			Option.getOrUndefined(
				Option.map(Option.fromUndefinedOr(opts.serviceNames), (serviceNames) =>
					CH.inList($.ServiceName, serviceNames),
				),
			),
			CH.when(opts.browser, (v: string) => $.BrowserName.eq(v)),
			CH.when(opts.country, (v: string) => $.Country.eq(v)),
			CH.when(opts.deviceType, (v: string) => $.DeviceType.eq(v)),
			// Exact userId match is row-level (pre-GROUP BY). The completed Version=2
			// row carries the identified UserId, so GROUP BY SessionId still surfaces
			// each matching session once — same row-level-filter reasoning as
			// hasErrors/ErrorCount above (see this file's header).
			CH.when(opts.userId, (v: string) => $.UserId.eq(v)),
			// Version-invariant like the facets above: VisitorId is written on every
			// row version of a session, so this is safe pre-GROUP BY.
			CH.when(opts.visitorId, (v: string) => $.VisitorId.eq(v)),
			// Name/email and group ride the same row-level reasoning as UserId above —
			// identify() writes them on every row version, so filtering pre-GROUP BY is
			// safe. One ILIKE spanning both name and email: the reader has a single box
			// and doesn't know which column their input lives in.
			CH.when(opts.userSearch, (v: string) =>
				$.UserName.ilike(likeContains(v)).or($.UserEmail.ilike(likeContains(v))),
			),
			CH.when(opts.groupName, (v: string) => $.GroupName.eq(v)),
			CH.when(opts.groupId, (v: string) => $.GroupId.eq(v)),
			CH.whenTrue(opts.hasErrors, () => $.ErrorCount.gt(0)),
			CH.when(opts.search, (v: string) => $.UrlInitial.ilike(likeContains(v))),
			// SessionId is version-invariant, so this is row-level like the rest.
			CH.when(opts.pagePath, (v: string) => inSubquery($.SessionId, pageVisitSessions(v))),
			tagFilter(opts.tags, $),
			// Version-invariant, so the keyset can sit in WHERE ahead of the GROUP BY
			// rather than becoming another post-aggregate predicate.
			CH.when(opts.cursor, (c: { startTime: DateTime.Utc; sessionId?: string }) =>
				c.sessionId === undefined
					? $.StartTime.lt(c.startTime)
					: $.StartTime.lt(c.startTime).or(
							$.StartTime.eq(c.startTime).and($.SessionId.lt(c.sessionId)),
						),
			),
		])
		.groupBy("sessionId")
}

type SessionListBaseColumns = OutputToColumnDefs<
	NonNullable<ReturnType<typeof sessionReplaysListBase>["_phantom"]>["output"]
>
type SessionActivityColumns = NullableColumnDefs<
	OutputToColumnDefs<NonNullable<ReturnType<typeof sessionActivityAggregateQuery>["_phantom"]>["output"]>
>

// Re-selects the base row from the `s` subquery, in the base's column order.
function sessionListColumns($: ColumnAccessor<SessionListBaseColumns>) {
	return {
		sessionId: $.sessionId,
		startTime: $.startTime,
		endTime: $.endTime,
		durationMs: $.durationMs,
		status: $.status,
		lastActivityAt: $.lastActivityAt,
		userId: $.userId,
		userName: $.userName,
		userEmail: $.userEmail,
		groupId: $.groupId,
		groupName: $.groupName,
		visitorId: $.visitorId,
		utmSource: $.utmSource,
		entryPath: $.entryPath,
		urlInitial: $.urlInitial,
		browserName: $.browserName,
		osName: $.osName,
		deviceType: $.deviceType,
		country: $.country,
		serviceName: $.serviceName,
		pageViews: $.pageViews,
		clickCount: $.clickCount,
		errorCount: $.errorCount,
		traceCount: $.traceCount,
		recorded: $.recorded,
		quality: $.quality,
		visitorIsNew: $.visitorIsNew,
	}
}

// durationMs is NULL for in-progress (Version=1-only) sessions; leaving it NULL
// deliberately excludes them from a duration filter (an unknown duration can't be
// said to fall within a bound). `!= null` so an explicit 0 bound still applies.
function durationConditions(opts: SessionReplaysListOpts, $: ColumnAccessor<SessionListBaseColumns>) {
	return [
		opts.durationMinMs != null ? $.durationMs.gte(opts.durationMinMs) : undefined,
		opts.durationMaxMs != null ? $.durationMs.lte(opts.durationMaxMs) : undefined,
	]
}

// The LEFT JOIN yields NULL activeTimeMs for sessions with no distilled
// session_events (the rrweb-only case the detail/MCP path reports as null).
// Coalesce to 0 so a max bound, or a min of 0, includes those zero-activity
// sessions instead of silently dropping them: a NULL comparison is itself NULL,
// which WHERE excludes. A min > 0 still (correctly) excludes them.
function activeTimeConditions(opts: SessionReplaysListOpts, a: ColumnAccessor<SessionActivityColumns>) {
	const activeMs = CH.coalesce(a.activeTimeMs, CH.lit(0))
	return [
		opts.activeTimeMinMs != null ? activeMs.gte(opts.activeTimeMinMs) : undefined,
		opts.activeTimeMaxMs != null ? activeMs.lte(opts.activeTimeMaxMs) : undefined,
	]
}

// Annotated because the branches select from different sources (the table, or
// the grouped subquery with or without joins); TS cannot unify their union at
// the compile call site.
export function sessionReplaysListQuery(
	opts: SessionReplaysListOpts,
): CHQuery<ColumnDefs, SessionReplaysListOutput> {
	const limit = opts.limit ?? 50
	const offset = opts.offset ?? 0
	const needsDurationFilter = opts.durationMinMs != null || opts.durationMaxMs != null
	const needsActiveFilter = opts.activeTimeMinMs != null || opts.activeTimeMaxMs != null
	const needsEventFilter =
		opts.eventType != null ||
		opts.eventLevel != null ||
		opts.eventMinStatus != null ||
		opts.eventUrlSearch != null ||
		opts.eventMessageSearch != null ||
		opts.eventTraceId != null ||
		opts.eventSessionHasError === true
	const base = sessionReplaysListBase(opts)

	// Event refinement path. When any `event*` predicate is set, INNER JOIN the
	// grouped session_events match subquery onto the session list (narrowing to
	// sessions that contain a matching event and surfacing its `matchCount`) and,
	// if active-time bounds are set, additionally LEFT JOIN the activity aggregate.
	// The web `listReplays` path never sets event filters, so its SQL is unchanged.
	if (needsEventFilter) {
		const eventJoined = fromQuery(base, "s").innerJoinQuery(
			sessionEventMatchQuery({
				type: opts.eventType,
				level: opts.eventLevel,
				minStatus: opts.eventMinStatus,
				urlSearch: opts.eventUrlSearch,
				messageSearch: opts.eventMessageSearch,
				traceId: opts.eventTraceId,
				sessionHasError: opts.eventSessionHasError,
			}),
			"e",
			(s, e) => s.sessionId.eq(e.sessionId),
		)
		if (needsActiveFilter) {
			return eventJoined
				.leftJoinQuery(sessionActivityAggregateQuery(), "a", (s, a) => s.sessionId.eq(a.sessionId))
				.select(($) => ({
					...sessionListColumns($),
					matchCount: $.e.matchCount,
					errorEventCount: $.e.errorEventCount,
				}))
				.where(($) => [...durationConditions(opts, $), ...activeTimeConditions(opts, $.a)])
				.orderBy(["startTime", "desc"], ["sessionId", "desc"])
				.limit(limit)
				.offset(offset)
				.format("JSON")
		}
		return eventJoined
			.select(($) => ({
				...sessionListColumns($),
				matchCount: $.e.matchCount,
				errorEventCount: $.e.errorEventCount,
			}))
			.where(($) => durationConditions(opts, $))
			.orderBy(["startTime", "desc"], ["sessionId", "desc"])
			.limit(limit)
			.offset(offset)
			.format("JSON")
	}

	// Fast path: no post-aggregate filters, the grouped query untouched (never
	// reads session_events).
	if (!needsDurationFilter && !needsActiveFilter) {
		return base
			.orderBy(["startTime", "desc"], ["sessionId", "desc"])
			.limit(limit)
			.offset(offset)
			.format("JSON")
	}

	// Duration and active-time bounds are post-aggregate predicates (argMax /
	// joined column), which the DSL can't put in WHERE/HAVING directly, so wrap
	// the grouped query in a subquery and filter there. Only the active-time
	// filter LEFT JOINs the session_events activity aggregate.
	if (needsActiveFilter) {
		return fromQuery(base, "s")
			.leftJoinQuery(sessionActivityAggregateQuery(), "a", (s, a) => s.sessionId.eq(a.sessionId))
			.select(sessionListColumns)
			.where(($) => [...durationConditions(opts, $), ...activeTimeConditions(opts, $.a)])
			.orderBy(["startTime", "desc"], ["sessionId", "desc"])
			.limit(limit)
			.offset(offset)
			.format("JSON")
	}

	return fromQuery(base, "s")
		.select(sessionListColumns)
		.where(($) => durationConditions(opts, $))
		.orderBy(["startTime", "desc"], ["sessionId", "desc"])
		.limit(limit)
		.offset(offset)
		.format("JSON")
}

// Populates the replays filter sidebar. Counts use uniq(SessionId) so the two
// ReplacingMergeTree rows per session (Version 1 + 2) don't double-count. Each
// dimension's own equality filter is excluded from its branch so the currently
// selected value doesn't collapse the facet to a single option.

export interface SessionReplaysFacetsOpts {
	serviceName?: string
	browser?: string
	country?: string
	deviceType?: string
	/** Exact match on the session's end-user id (narrows every facet branch). */
	userId?: string
	/** Substring match on the identified user's name or email (narrows every branch). */
	userSearch?: string
	/** Exact match on the identified group name — excluded from its own branch. */
	groupName?: string
	/** Exact match on the identified group's id. No facet branch, so it narrows every dimension. */
	groupId?: string
	/**
	 * Exact match on the persistent visitor id, mirroring the list query.
	 *
	 * It has no facet branch of its own, so like `userId` it narrows every
	 * dimension. Omitting it left the sidebar and the header counts describing
	 * the whole org while the list beside them showed one browser's sessions.
	 */
	visitorId?: string
	hasErrors?: boolean
	search?: string
	/** Exact visited page path — excluded from its own (page) branch. */
	pagePath?: string
	/** Required tags — excluded from their own (tag) branch. */
	tags?: ReadonlyArray<SessionTag>
	/** Session length bounds, excluded from the length distribution they are picked from. */
	durationMinMs?: number
	durationMaxMs?: number
}

export type SessionReplaysFacetsOutput = FacetOutput

type SessionFacetKey = "service" | "browser" | "country" | "device" | "group" | "page" | "tag"

export function sessionReplaysFacetsQuery(
	opts: SessionReplaysFacetsOpts,
): CHUnionQuery<SessionReplaysFacetsOutput> {
	const baseWhere = (
		$: ColumnAccessor<typeof Datasources.sessionReplays.columns>,
		exclude?: SessionFacetKey | "duration",
	): Array<CH.Condition | undefined> => [
		$.OrgId.eq(orgIdParam),
		$.StartTime.gte(param.dateTime("startTime")),
		$.StartTime.lte(param.dateTime("endTime")),
		exclude === "service" ? undefined : CH.when(opts.serviceName, (v: string) => $.ServiceName.eq(v)),
		exclude === "browser" ? undefined : CH.when(opts.browser, (v: string) => $.BrowserName.eq(v)),
		exclude === "country" ? undefined : CH.when(opts.country, (v: string) => $.Country.eq(v)),
		exclude === "device" ? undefined : CH.when(opts.deviceType, (v: string) => $.DeviceType.eq(v)),
		exclude === "group" ? undefined : CH.when(opts.groupName, (v: string) => $.GroupName.eq(v)),
		CH.when(opts.groupId, (v: string) => $.GroupId.eq(v)),
		// Like UserId below: no facet branch of its own, so it narrows every dimension.
		CH.when(opts.userSearch, (v: string) =>
			$.UserName.ilike(likeContains(v)).or($.UserEmail.ilike(likeContains(v))),
		),
		// UserId has no facet branch (high cardinality), so it's never excluded — it
		// narrows every dimension's counts to the selected user.
		CH.when(opts.userId, (v: string) => $.UserId.eq(v)),
		CH.when(opts.visitorId, (v: string) => $.VisitorId.eq(v)),
		CH.whenTrue(opts.hasErrors, () => $.ErrorCount.gt(0)),
		CH.when(opts.search, (v: string) => $.UrlInitial.ilike(likeContains(v))),
		exclude === "page"
			? undefined
			: CH.when(opts.pagePath, (v: string) => inSubquery($.SessionId, pageVisitSessions(v))),
		exclude === "tag" ? undefined : tagFilter(opts.tags, $),
		exclude === "duration" ? undefined : lengthFilter(opts, $),
	]

	const makeFacet = (
		facetType: SessionFacetKey,
		column: ($: ColumnAccessor<typeof Datasources.sessionReplays.columns>) => CH.Expr<string>,
		limit = 50,
	) =>
		from(Datasources.sessionReplays)
			.select(($) => ({
				name: column($),
				count: CH.uniq($.SessionId),
				facetType: CH.lit(facetType),
			}))
			.where(($) => [...baseWhere($, facetType), column($).neq("")])
			.groupBy("name")
			.orderBy(["count", "desc"])
			.limit(limit)

	// Pages visited, by sessions that reached them. Unlike the other facets this
	// counts from `product_events` (a session visits many pages), narrowed to the
	// sessions every other active filter admits. That session set is always
	// applied, not only when a filter is set: it is what restricts the count to
	// sessions that *started* in the window, which is the population the list and
	// the other facets describe. 200 rather than 50 because the sidebar searches
	// this list client-side, and paths are the one long-tailed dimension here.
	const pageFacet = from(Datasources.productEvents)
		.select(($) => ({
			name: $.PagePath,
			count: CH.uniq($.SessionId),
			facetType: CH.lit("page"),
		}))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			$.Timestamp.gte(param.dateTime("startTime")),
			$.Timestamp.lte(param.dateTime("endTime")),
			$.Kind.eq("navigation"),
			$.PagePath.neq(""),
			inSubquery(
				$.SessionId,
				from(Datasources.sessionReplays)
					.select(($$) => ({ SessionId: $$.SessionId }))
					.where(($$) => baseWhere($$, "page")),
			),
		])
		.groupBy("name")
		.orderBy(["count", "desc"])
		.limit(200)

	// Session-length distribution, as half-octave log buckets from 1s:
	//   floor_ms = round(pow(2, floor(log2(clamped_s) * 2) / 2) * 1000)
	// so buckets run 1s, 1.41s, 2s, 2.83s, 4s … and each ceiling is floor × √2
	// (the sidebar derives it that way rather than duplicating this formula).
	// Anything ≤ 1s clamps into the first bucket.
	//
	// Only the completed Version=2 row carries a DurationMs (see this file's
	// header), so `DurationMs > 0` yields one row per finished session without a
	// GROUP BY SessionId — keeping this branch flat like the facet branches
	// above. NULL durations (in-progress sessions) fail the predicate and drop
	// out, matching how the list query treats them. The count is uniq(SessionId)
	// rather than count() so un-merged duplicate v2 rows can't inflate a bucket.
	const bucketFloorMs = ($: ColumnAccessor<typeof Datasources.sessionReplays.columns>): CH.Expr<number> =>
		CH.round_(pow(2, floor_(log2(greatestNonNull($.DurationMs, 1000).div(1000)).mul(2)).div(2)).mul(1000))

	const durationHistogram = from(Datasources.sessionReplays)
		.select(($) => ({
			name: CH.toString_(CH.toUInt64(bucketFloorMs($))),
			count: CH.uniq($.SessionId),
			facetType: CH.lit("durationBucket"),
		}))
		.where(($) => [...baseWhere($, "duration"), $.DurationMs.gt(0)])
		.groupBy("name")
		.limit(40)

	// Percentiles for the preset chips ("> p50 · 47s"). Same predicate as the
	// histogram, so both describe the same population. Un-merged duplicate v2
	// rows would weight a session twice here — immaterial for a preset threshold.
	//
	// The cast to UInt64 is load-bearing: every other branch's count is uniq()'s
	// UInt64, and ClickHouse rejects a UNION ALL that mixes it with quantile()'s
	// Float64 ("no supertype for types Float64, UInt64"). Durations are whole
	// milliseconds anyway. finiteOrZero guards the empty-window case, where
	// the quantile is NULL and the count column takes none.
	const durationStat = (label: string, q: number) =>
		from(Datasources.sessionReplays)
			.select(($) => ({
				name: CH.lit(label),
				count: CH.toUInt64(finiteOrZero(CH.round_(CH.quantile(q)(assumeNotNull($.DurationMs))))),
				facetType: CH.lit("durationStat"),
			}))
			.where(($) => [...baseWhere($, "duration"), $.DurationMs.gt(0)])

	// Window totals for the page header. The header used to count the rows the
	// client had scrolled into memory while the chips beside it counted the whole
	// window, so "50 sessions" sat next to "2,018 with errors" as if the two were
	// comparable. Both branches carry every active filter, so the header always
	// describes the same population as the list under it.
	const totalSessions = from(Datasources.sessionReplays)
		.select(($) => ({
			name: CH.lit("total"),
			count: CH.uniq($.SessionId),
			facetType: CH.lit("total"),
		}))
		.where(baseWhere)

	// Sessions happening right now, on the same definition the analytics live
	// badge uses: recent activity, not a `Status` that never got its unload row.
	// `endTime` is the window's own anchor rather than now(), so the number a
	// historical window reports stays put instead of decaying to zero.
	//
	// Counted over raw rows, so a session that *ended* inside the window still
	// has an earlier `active` row and is counted. That over-counts by the
	// sessions which finished in the last five minutes — bounded, and every one
	// of them was live moments ago. Excluding them exactly would need argMax
	// dedup, which no other branch of this flat UNION does.
	const liveSessions = from(Datasources.sessionReplays)
		.select(($) => ({
			name: CH.lit("live"),
			count: CH.uniqIf(
				$.SessionId,
				$.Status.eq("active").and(
					CH.coalesce($.LastActivityAt, $.StartTime).gte(
						CH.intervalSub(
							CH.toDateTime(utcSecondsParam("endTime")),
							SESSION_LIVE_WINDOW_SECONDS,
						),
					),
				),
			),
			facetType: CH.lit("live"),
		}))
		.where(baseWhere)

	return unionAll(
		makeFacet("service", ($) => $.ServiceName),
		makeFacet("browser", ($) => $.BrowserName),
		makeFacet("country", ($) => $.Country),
		makeFacet("device", ($) => $.DeviceType),
		// GroupName is the company/team a session belongs to. makeFacet already drops
		// the `= ''` rows, so sessions recorded before identify() never surface as a
		// blank option.
		makeFacet("group", ($) => $.GroupName),
		pageFacet,
		sessionTagFacet(($) => baseWhere($, "tag"), opts.tags),
		durationHistogram,
		durationStat("p50", 0.5),
		durationStat("p95", 0.95),
		totalSessions,
		liveSessions,
		// Distinct sessions with at least one recorded error (drives the "Has
		// errors" toggle count). Its own hasErrors filter is omitted here.
		from(Datasources.sessionReplays)
			.select(($) => ({
				name: CH.lit("error"),
				count: CH.uniq($.SessionId),
				facetType: CH.lit("error"),
			}))
			.where(($) => [
				$.OrgId.eq(orgIdParam),
				$.StartTime.gte(param.dateTime("startTime")),
				$.StartTime.lte(param.dateTime("endTime")),
				CH.when(opts.serviceName, (v: string) => $.ServiceName.eq(v)),
				CH.when(opts.browser, (v: string) => $.BrowserName.eq(v)),
				CH.when(opts.country, (v: string) => $.Country.eq(v)),
				CH.when(opts.deviceType, (v: string) => $.DeviceType.eq(v)),
				CH.when(opts.userId, (v: string) => $.UserId.eq(v)),
				CH.when(opts.visitorId, (v: string) => $.VisitorId.eq(v)),
				CH.when(opts.groupName, (v: string) => $.GroupName.eq(v)),
				CH.when(opts.groupId, (v: string) => $.GroupId.eq(v)),
				CH.when(opts.userSearch, (v: string) =>
					$.UserName.ilike(likeContains(v)).or($.UserEmail.ilike(likeContains(v))),
				),
				CH.when(opts.search, (v: string) => $.UrlInitial.ilike(likeContains(v))),
				CH.when(opts.pagePath, (v: string) => inSubquery($.SessionId, pageVisitSessions(v))),
				tagFilter(opts.tags, $),
				lengthFilter(opts, $),
				$.ErrorCount.gt(0),
			]),
	).format("JSON")
}

// (OrgId, SessionId) is the full sort-key prefix, so this is an O(log N)
// lookup. Dedup the ReplacingMergeTree versions by taking the highest Version.
//
// session_replays is PARTITION BY toDate(StartTime); the optional startTime/
// endTime bounds (version-invariant column, identical across v1/v2) prune the
// daily partitions a deep-scan would otherwise touch. Omit to scan all.

export interface SessionReplayDetailOpts {
	startTime?: DateTime.Utc
	endTime?: DateTime.Utc
}

export interface SessionReplayDetailOutput {
	readonly sessionId: string
	readonly startTime: DateTime.Utc
	readonly endTime: DateTime.Utc | null
	readonly durationMs: number | null
	readonly status: string
	readonly userId: string
	readonly urlInitial: string
	readonly userAgent: string
	readonly browserName: string
	readonly osName: string
	readonly deviceType: string
	readonly country: string
	readonly serviceName: string
	readonly pageViews: number
	readonly clickCount: number
	readonly errorCount: number
	readonly traceIds: ReadonlyArray<string>
	readonly resourceAttributes: string
	readonly version: number
}

export function getSessionReplayQuery(opts: SessionReplayDetailOpts = {}) {
	return from(Datasources.sessionReplays)
		.select(($) => ({
			version: $.Version,
			sessionId: $.SessionId,
			startTime: $.StartTime,
			endTime: $.EndTime,
			durationMs: $.DurationMs,
			status: $.Status,
			userId: $.UserId,
			urlInitial: $.UrlInitial,
			userAgent: $.UserAgent,
			browserName: $.BrowserName,
			osName: $.OsName,
			deviceType: $.DeviceType,
			country: $.Country,
			serviceName: $.ServiceName,
			pageViews: $.PageViews,
			clickCount: $.ClickCount,
			errorCount: $.ErrorCount,
			traceIds: $.TraceIds,
			resourceAttributes: CH.toJSONString($.ResourceAttributes),
			// Analytics dimensions (migration 0011). Selected on the detail row only:
			// this is where "who was this and where did they come from" is rendered,
			// and the list pays for every column on every page.
			visitorId: $.VisitorId,
			visitorIsNew: $.VisitorIsNew,
			userEmail: $.UserEmail,
			userName: $.UserName,
			groupId: $.GroupId,
			groupName: $.GroupName,
			userTraits: CH.toJSONString($.UserTraits),
			referrer: $.Referrer,
			referrerHost: $.ReferrerHost,
			utmSource: $.UtmSource,
			utmMedium: $.UtmMedium,
			utmCampaign: $.UtmCampaign,
			utmTerm: $.UtmTerm,
			utmContent: $.UtmContent,
			host: $.Host,
			entryPath: $.EntryPath,
			exitPath: $.ExitPath,
			language: $.Language,
			lastActivityAt: $.LastActivityAt,
		}))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			$.SessionId.eq(param.string("sessionId")),
			CH.when(opts.startTime, (v: DateTime.Utc) => $.StartTime.gte(v)),
			CH.when(opts.endTime, (v: DateTime.Utc) => $.StartTime.lte(v)),
		])
		.orderBy(["version", "desc"])
		.limit(1)
		.format("JSON")
}

// Two builders, deliberately split: `sessionReplayChunkIndexQuery` returns the
// timeline without payloads, and `sessionReplayEventsQuery` returns payloads for
// a bounded chunk range. Playback fetches the index once, then pulls ranges on
// demand. Reading every chunk's `Events` in one go is what made large sessions
// fail — see the range opts below.
//
// session_replay_events is a plain MergeTree — each chunk is written exactly
// once, so no dedup is needed. Sorted by (OrgId, SessionId, ChunkSeq) so the
// player receives chunks in replay order.
//
// The table is PARTITION BY toDate(Timestamp) with a 30-day TTL. (OrgId,
// SessionId) is a perfect sort-key prefix, but without a Timestamp predicate
// ClickHouse must read the primary index of every daily partition to find this
// session's chunks. The optional startTime/endTime bounds (the caller passes
// the session's time window) prune to the 1-2 partitions the session spans.

export interface SessionReplayChunkIndexOpts {
	/** Optional session time window — prunes daily partitions. Omit to scan all. */
	startTime?: DateTime.Utc
	endTime?: DateTime.Utc
}

/**
 * Every chunk of a session EXCEPT its payload — the playback timeline and byte
 * budget in one cheap read.
 *
 * This is what makes bounded playback possible: the player learns how many
 * chunks exist, how big each one is, where the checkpoints (seek anchors) are,
 * and which chunk covers a given moment — all without touching `Events`. On a
 * MergeTree, omitting the wide column means its granules are never read, so
 * this stays milliseconds even on a session whose payload is hundreds of MB.
 */
export function sessionReplayChunkIndexQuery(opts: SessionReplayChunkIndexOpts = {}) {
	return from(Datasources.sessionReplayEvents)
		.select(($) => ({
			chunkSeq: $.ChunkSeq,
			timestamp: $.Timestamp,
			durationMs: $.DurationMs,
			eventCount: $.EventCount,
			byteSize: $.ByteSize,
			isCheckpoint: $.IsCheckpoint,
		}))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			$.SessionId.eq(param.string("sessionId")),
			CH.when(opts.startTime, (v: DateTime.Utc) => $.Timestamp.gte(v)),
			CH.when(opts.endTime, (v: DateTime.Utc) => $.Timestamp.lte(v)),
		])
		.orderBy(["chunkSeq", "asc"])
		.format("JSON")
}

export interface SessionReplayEventsOpts {
	/** Optional session time window — prunes daily partitions. Omit to scan all. */
	startTime?: DateTime.Utc
	endTime?: DateTime.Utc
	/**
	 * Inclusive chunk-sequence window. Callers get these from the chunk index and
	 * fetch a session in bounded slices — selecting `Events` for a whole session
	 * buffers the entire payload (p99 ~594 MB) into a 128 MB Worker.
	 */
	fromChunkSeq?: number
	toChunkSeq?: number
	/** Row cap — the last line of defence if the range is miscomputed. */
	limit?: number
	/** Page within the range, for the public cursor-paginated surface. */
	offset?: number
	/**
	 * Read each row's period as the column default instead of `RetentionDays`: for a self-managed
	 * cluster below migration 0075, which lacks the column and never stamps it.
	 */
	unstampedPeriods?: boolean
}

export function sessionReplayEventsQuery(opts: SessionReplayEventsOpts = {}) {
	const query = from(Datasources.sessionReplayEvents)
		.select(($) => ({
			chunkSeq: $.ChunkSeq,
			timestamp: $.Timestamp,
			durationMs: $.DurationMs,
			eventCount: $.EventCount,
			byteSize: $.ByteSize,
			events: $.Events,
			isCheckpoint: $.IsCheckpoint,
			retentionDays: opts.unstampedPeriods
				? CH.rawExpr(`toUInt16(${DEFAULT_RETENTION_DAYS.sessions})`, T.uint16)
				: $.RetentionDays,
		}))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			$.SessionId.eq(param.string("sessionId")),
			CH.when(opts.startTime, (v: DateTime.Utc) => $.Timestamp.gte(v)),
			CH.when(opts.endTime, (v: DateTime.Utc) => $.Timestamp.lte(v)),
			Option.getOrUndefined(
				Option.map(Option.fromUndefinedOr(opts.fromChunkSeq), (fromChunkSeq) =>
					$.ChunkSeq.gte(fromChunkSeq),
				),
			),
			Option.getOrUndefined(
				Option.map(Option.fromUndefinedOr(opts.toChunkSeq), (toChunkSeq) =>
					$.ChunkSeq.lte(toChunkSeq),
				),
			),
		])
		.orderBy(["chunkSeq", "asc"])
	// `ORDER BY chunkSeq ASC` makes the truncation deterministic: a clipped range
	// loses the tail, never a hole in the middle.
	if (opts.limit === undefined) return query.format("JSON")
	const limited = query.limit(opts.limit)
	return (opts.offset === undefined ? limited : limited.offset(opts.offset)).format("JSON")
}

export interface SessionsForTraceOpts {
	traceId: string
	limit?: number
	offset?: number
}

export function sessionsForTraceQuery(opts: SessionsForTraceOpts) {
	return from(Datasources.sessionReplays)
		.select(($) => ({
			sessionId: $.SessionId,
			startTime: argMax($.StartTime, $.Version),
			durationMs: argMax($.DurationMs, $.Version),
		}))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			$.StartTime.gte(param.dateTime("startTime")),
			$.StartTime.lte(param.dateTime("endTime")),
			has($.TraceIds, CH.lit(opts.traceId)),
		])
		.groupBy("sessionId")
		.orderBy(["startTime", "desc"], ["sessionId", "desc"])
		.limit(opts.limit ?? 10)
		.offset(opts.offset ?? 0)
		.format("JSON")
}

// One row per TraceId, used to draw a single bar per trace on the session
// replay timeline (the expandable span lanes fetch full spans on demand via
// spanHierarchyQuery). Reads `traces` seeked through `trace_index`; the
// startTime/endTime bounds (the session's own span plus slack) bound both the
// index lookup and the span read. The root span (ParentSpanId = '') supplies
// the trace's name/service/duration, with a fallback for traces whose root
// span wasn't ingested.

/** Most trace ids one summaries read takes; the query returns at most this many rows. */
export const MAX_SESSION_TRACE_SUMMARIES = 200

const SESSION_TRACE_MARGIN = { minutes: 15 }
/** The browser SDK's session lifetime cap: the end of a session that never reported one. */
const SESSION_MAX_LIFETIME = { hours: 24 }

/** A session's correlated traces fired within its span; the margin covers spans that outlast it. */
export const sessionTraceWindow = (startTime: DateTime.Utc, endTime: DateTime.Utc | null) => ({
	startTime: DateTime.subtract(startTime, SESSION_TRACE_MARGIN),
	endTime: DateTime.add(endTime ?? DateTime.add(startTime, SESSION_MAX_LIFETIME), SESSION_TRACE_MARGIN),
})

export interface SessionTraceSummariesOpts {
	/** The correlated trace ids to summarize (from session_replays.TraceIds). */
	traceIds: ReadonlyArray<string>
	/** The session's window. Omit only without a known time: the index lookup then probes every partition. */
	startTime?: DateTime.Utc
	endTime?: DateTime.Utc
	limit?: number
}

export interface SessionTraceSummaryOutput {
	readonly traceId: string
	readonly startTime: DateTime.Utc
	readonly durationMs: number
	readonly rootSpanName: string
	readonly rootServiceName: string
	/** Root span's OTel kind as stored (e.g. `Client`), so the UI can format the HTTP label. */
	readonly rootSpanKind: string
	/** Root span's HTTP attributes (`ROOT_SPAN_ATTR_KEYS`), JSON-encoded, parsed by the UI for `getHttpInfo`. */
	readonly rootSpanAttributes: string
	readonly spanCount: number
	readonly hasError: number
}

export function sessionTraceSummariesQuery(opts: SessionTraceSummariesOpts) {
	const limit = opts.limit ?? MAX_SESSION_TRACE_SUMMARIES
	const window =
		opts.startTime !== undefined && opts.endTime !== undefined
			? utcTraceWindow(opts.startTime, opts.endTime)
			: undefined

	return from(Datasources.traces)
		.select(($) => {
			const isRoot = $.ParentSpanId.eq("")
			// Root span duration is the canonical "trace duration" elsewhere in the
			// codebase; fall back to the widest span when no root span is present.
			const entryDurationMs = CH.maxIf($.Duration, isRoot).div(1000000)
			const fallbackDurationMs = CH.max_($.Duration).div(1000000)
			// Pick the root's map per trace, then project and serialize once per row
			// out; `anyIf(toJSONString(...))` serialized every span's whole map.
			const rootAttributes = CH.anyIf($.SpanAttributes, isRoot)
			return {
				traceId: $.TraceId,
				startTime: CH.min_($.Timestamp),
				durationMs: CH.if_(entryDurationMs.gt(0), entryDurationMs, fallbackDurationMs),
				rootSpanName: CH.coalesce(CH.nullIf(CH.anyIf($.SpanName, isRoot), ""), CH.any_($.SpanName)),
				rootServiceName: CH.coalesce(
					CH.nullIf(CH.anyIf($.ServiceName, isRoot), ""),
					CH.any_($.ServiceName),
				),
				// Root span's kind + HTTP attributes let the UI render the canonical
				// label (`POST /api/foo`) instead of the raw span name. Traces with no
				// ingested root span carry blanks, and getHttpInfo parses the name.
				rootSpanKind: CH.anyIf($.SpanKind, isRoot),
				rootSpanAttributes: CH.toJSONString(
					CH.mapLiteral(
						...Arr.map(
							ROOT_SPAN_ATTR_KEYS,
							(key) => [key, CH.mapGet(rootAttributes, key)] as const,
						),
					),
				),
				spanCount: CH.count(),
				hasError: CH.if_(CH.countIf($.StatusCode.eq("Error")).gt(0), CH.lit(1), CH.lit(0)),
			}
		})
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			inTraces((id) => id.in_(...opts.traceIds), window),
			CH.when(opts.startTime, (v: DateTime.Utc) => $.Timestamp.gte(v)),
			CH.when(opts.endTime, (v: DateTime.Utc) => $.Timestamp.lte(v)),
		])
		.groupBy("traceId")
		.orderBy(["startTime", "asc"])
		.limit(limit)
		.format("JSON")
}
