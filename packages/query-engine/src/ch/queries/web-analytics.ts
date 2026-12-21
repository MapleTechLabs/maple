// Browser analytics spans three coverage tiers:
// - navigation rows in `session_events` provide page views and URLs;
// - base `session_replays` columns provide device, country, and duration;
// - the optional analytics block provides visitor, acquisition, and language.
// `identifiedSessions` reports the third tier's coverage alongside totals.
//
// `session_replays` may expose both session versions before merging, so counts
// use `uniq[If](SessionId)`. Page views come from append-only navigation events.
// WHERE clauses use only columns written identically to both session versions.

import { Number as Num, Array as Arr, Record as Rec, String as Str, type DateTime, Option } from "effect"
import * as CH from "@maple-dev/effect-orm/expr"
import {
	param,
	from,
	fromQuery,
	fromUnion,
	inSubquery,
	unionAll,
	compileFnCall,
} from "@maple-dev/effect-orm/clickhouse"
import type { ColumnAccessor, CHQuery, ColumnDefs } from "@maple-dev/effect-orm/clickhouse"
import * as T from "@maple-dev/effect-orm/clickhouse"
import * as Datasources from "@maple/domain/tinybird/datasources"
import { orgIdParam, utcSecondsParam } from "../tables"
import { isBotCond } from "../user-agent"
import { finiteOrZero } from "./format"
import type { FacetOutput } from "./query-helpers"
import { SESSION_LIVE_WINDOW_SECONDS, WEB_ANALYTICS_UNSET } from "@maple/domain/query-engine"

/**
 * The page-view discriminator: `session_events.Type` on the raw path,
 * `product_events.Kind` on the rollup. Deliberately not `EventName = '$pageview'` —
 * `track()` takes a caller-supplied name with no reserved-prefix check, so a
 * customer calling `track('$pageview')` would inflate the count. `Kind` carries
 * the source `Type` through untouched, which is what makes the two paths
 * provably identical.
 */
const NAVIGATION = "navigation"

/**
 * The custom-event discriminator, the other value `product_events.Kind` takes. A
 * `track(name)` call lands as `Type = 'custom'` with the name in `Message` on the
 * raw table and as `Kind = 'custom'` / `EventName = name` on the rollup.
 */
const CUSTOM = "custom"

type EventKind = typeof NAVIGATION | typeof CUSTOM

// assumeNotNull(x) — drops the Nullable wrapper for a caller whose WHERE (or, as
// below, whose `-If` condition) already excludes the NULLs. Generic per call
// site, so declared here rather than via defineFn — same as session-replays.ts.
function assumeNotNull<T>(value: CH.Expr<T | null>): CH.Expr<T> {
	return compileFnCall<T>("assumeNotNull", value)
}

/**
 * The URL-driven filter surface, shared by every query on the page so a facet
 * click narrows all of them identically.
 *
 * `host` / `pagePath` are the two that `session_events` can serve directly off
 * `Url`, and they reach `session_replays` through
 * {@link navigationSessionsSubquery}. The rest are `session_replays` columns and
 * reach `session_events` through {@link matchingSessionsSubquery} — the same
 * semi-join in the other direction.
 */
export interface WebAnalyticsFilters {
	readonly host?: string | undefined
	readonly pagePath?: string | undefined
	readonly referrerHost?: string | undefined
	readonly country?: string | undefined
	readonly deviceType?: string | undefined
	readonly browserName?: string | undefined
	readonly osName?: string | undefined
	readonly language?: string | undefined
	readonly utmSource?: string | undefined
	readonly utmMedium?: string | undefined
	readonly utmCampaign?: string | undefined
	/** `new` keeps first-ever sessions for a visitor, `returning` the rest. */
	readonly visitorType?: "new" | "returning" | undefined
	/**
	 * Which agents count. `humans` and `bots` partition the window on
	 * {@link isBotCond}; `all` (and an absent value) applies no predicate.
	 *
	 * Not defaulted to `humans` here even though that is the number a site owner
	 * means by "visitors" — it would silently restate every historical figure on
	 * the page, and on the orgs where bots are most of the traffic the change is
	 * an order of magnitude. The page ships the split visible and the choice
	 * explicit; see the bot-share tile.
	 */
	readonly traffic?: "all" | "humans" | "bots" | undefined
	/**
	 * Sessions in which a `track(eventName)` call fired — a semi-join on
	 * `SessionId` against the custom rows of the page-view source, independent of
	 * `host` / `pagePath` (see {@link eventSessionsSubquery}).
	 */
	readonly eventName?: string | undefined
	/**
	 * Read page views from the `product_events` rollup instead of `session_events`.
	 *
	 * Purely a source swap — every predicate below has a one-to-one counterpart on
	 * the rollup (`Type`→`Kind`, `domain(Url)`→`Host`, `path(Url)`→`PagePath`),
	 * so both paths must return byte-identical numbers. It is threaded through the
	 * shared helpers rather than forking the query builders precisely so that
	 * property stays checkable: there is one definition of the filter semantics,
	 * and only the table it resolves against changes.
	 */
	readonly useProductEvents?: boolean
}

/**
 * The same filter surface under the name the funnel queries use — the
 * `/analytics` sidebar narrows page views and funnels identically, and
 * `product-events.ts` narrows through {@link replaysWhere} exactly as
 * the page-view queries do.
 */
export type ProductEventsFilters = WebAnalyticsFilters

/** Which `session_replays` dimensions a facet branch can exclude from its own WHERE. */
export type WebAnalyticsFacetKey =
	| "referrerHost"
	| "country"
	| "deviceType"
	| "browserName"
	| "osName"
	| "language"
	| "utmSource"
	| "utmMedium"
	| "utmCampaign"
	| "entryPath"
	| "exitPath"
	| "host"
	| "eventName"

type ReplaysAccessor = ColumnAccessor<typeof Datasources.sessionReplays.columns>
type EventsAccessor = ColumnAccessor<typeof Datasources.sessionEvents.columns>
type ProductEventsAccessor = ColumnAccessor<typeof Datasources.productEvents.columns>

/**
 * The page-view predicate over raw `session_events`.
 *
 * `Type = 'navigation'` leans on the `idx_type set(16)` skip index and the
 * `Timestamp` bounds prune `PARTITION BY toDate(Timestamp)` — which is all the
 * pruning available, since `Timestamp` sits third in that table's sorting key.
 * `domain()`/`path()` are evaluated per scanned row.
 */
function navigationConditionsRaw(
	$: EventsAccessor,
	filters: WebAnalyticsFilters,
	only?: "host" | "pagePath",
): Array<CH.Condition | undefined> {
	return eventConditionsRaw($, filters, NAVIGATION, only)
}

/**
 * The predicate {@link navigationConditionsRaw} is the page-view case of: the
 * same org / time / URL bounds over raw `session_events`, for either of the two
 * event types product analytics reads. Custom events carry the `Url` of the page
 * they fired on, so `host` / `pagePath` mean the same thing for both kinds.
 */
function eventConditionsRaw(
	$: EventsAccessor,
	filters: WebAnalyticsFilters,
	kind: EventKind,
	only?: "host" | "pagePath",
): Array<CH.Condition | undefined> {
	return [
		$.OrgId.eq(orgIdParam),
		$.Timestamp.gte(param.dateTime("startTime")),
		$.Timestamp.lte(param.dateTime("endTime")),
		$.Type.eq(kind),
		only === "pagePath" ? undefined : CH.when(filters.host, (v: string) => CH.domain_($.Url).eq(v)),
		only === "host" ? undefined : CH.when(filters.pagePath, (v: string) => CH.path_($.Url).eq(v)),
	]
}

/**
 * The same predicate over the `product_events` rollup — the one-to-one counterpart
 * of {@link navigationConditionsRaw}, and the reason the two paths can be held
 * to byte-identical results.
 *
 * Here `Timestamp` is second in the sorting key, so the bounds are a real
 * primary-index range rather than day-granularity partition pruning, the table
 * holds only the two event types product analytics asks about, and `Host` /
 * `PagePath` were parsed once at write time instead of once per scanned row.
 */
function navigationConditionsRollup(
	$: ProductEventsAccessor,
	filters: WebAnalyticsFilters,
	only?: "host" | "pagePath",
): Array<CH.Condition | undefined> {
	return eventConditionsRollup($, filters, NAVIGATION, only)
}

/** The rollup counterpart of {@link eventConditionsRaw}. */
function eventConditionsRollup(
	$: ProductEventsAccessor,
	filters: WebAnalyticsFilters,
	kind: EventKind,
	only?: "host" | "pagePath",
): Array<CH.Condition | undefined> {
	return [
		$.OrgId.eq(orgIdParam),
		$.Timestamp.gte(param.dateTime("startTime")),
		$.Timestamp.lte(param.dateTime("endTime")),
		$.Kind.eq(kind),
		only === "pagePath" ? undefined : CH.when(filters.host, (v: string) => $.Host.eq(v)),
		only === "host" ? undefined : CH.when(filters.pagePath, (v: string) => $.PagePath.eq(v)),
	]
}

/**
 * `SELECT SessionId FROM <page-view source> WHERE <navigation matching host/path>` —
 * which sessions actually viewed the filtered page or site.
 *
 * This is how the `host` and `pagePath` filters reach `session_replays`, and it
 * is a semi-join rather than an `EntryPath = …` predicate for a reason.
 * `EntryPath`, `ExitPath` and `Host` are all part of the migration-0011
 * analytics block, so on an org whose SDK build predates it they are `''` for
 * every row — filtering them made the KPI rail report **0 sessions** directly
 * beside a top-pages panel showing 27k page views for the very page being
 * filtered on. `session_events` has no such gap, and "sessions that viewed this
 * page" is the better definition anyway: entering or exiting on a page is a
 * narrower thing than visiting it.
 *
 * `only` restricts which of the two filters the subquery honours, so a facet
 * branch can exclude its own dimension (see `replaysWhere`).
 *
 * This subquery is inlined into **every one of the twelve breakdown branches**
 * whenever a page filter is active, which is what made a single top-pages click
 * the most expensive interaction on the page. Pointing it at `product_events` is
 * the main reason that table exists.
 */
function navigationSessionsSubquery(
	filters: WebAnalyticsFilters,
	only?: "host" | "pagePath",
	within?: SessionIdsQuery,
): SessionIdsQuery {
	return filters.useProductEvents
		? from(Datasources.productEvents)
				.select(($) => ({ sessionId: $.SessionId }))
				.where(($) => [
					...navigationConditionsRollup($, filters, only),
					withinSessions($.SessionId, within),
				])
				.groupBy("sessionId")
		: from(Datasources.sessionEvents)
				.select(($) => ({ sessionId: $.SessionId }))
				.where(($) => [
					...navigationConditionsRaw($, filters, only),
					withinSessions($.SessionId, within),
				])
				.groupBy("sessionId")
}

type SessionIdsQuery = CHQuery<ColumnDefs, { readonly sessionId: string }>

/** Narrows a semi-join's own scan to `within`, when given, so its set stays as small as its use. */
function withinSessions(sessionId: CH.Expr<string>, within?: SessionIdsQuery): CH.Condition | undefined {
	return Option.getOrUndefined(
		Option.map(Option.fromUndefinedOr(within), (within) => inSubquery(sessionId, within)),
	)
}

/**
 * `SELECT SessionId FROM <page-view source> WHERE <custom event named eventName>` —
 * which sessions fired the selected `track()` event.
 *
 * Deliberately independent of `host` / `pagePath`: "sessions that fired
 * `signup_started`" and "sessions that viewed `/pricing`" compose as two
 * semi-joins, so an event filter never silently narrows to events fired *on*
 * the filtered page. The `EventName` skip index on the rollup is what makes the
 * equality cheap for a rare event.
 */
function eventSessionsSubquery(
	filters: WebAnalyticsFilters,
	eventName: string,
	within?: SessionIdsQuery,
): SessionIdsQuery {
	return filters.useProductEvents
		? from(Datasources.productEvents)
				.select(($) => ({ sessionId: $.SessionId }))
				.where(($) => [
					...eventConditionsRollup($, {}, CUSTOM),
					$.EventName.eq(eventName),
					withinSessions($.SessionId, within),
				])
				.groupBy("sessionId")
		: from(Datasources.sessionEvents)
				.select(($) => ({ sessionId: $.SessionId }))
				.where(($) => [
					...eventConditionsRaw($, {}, CUSTOM),
					$.Message.eq(eventName),
					withinSessions($.SessionId, within),
				])
				.groupBy("sessionId")
}

/**
 * The `eventName` semi-join clause, appended to every query on the page —
 * source-independent, like {@link replaysSemiJoin}. `exclude` lets the events
 * breakdown drop its own filter so the alternatives stay listed.
 */
function eventSemiJoin(
	sessionId: CH.Expr<string>,
	filters: WebAnalyticsFilters,
	exclude?: WebAnalyticsFacetKey,
	within?: SessionIdsQuery,
): CH.Condition | undefined {
	return exclude !== "eventName" && filters.eventName !== undefined
		? inSubquery(sessionId, eventSessionsSubquery(filters, filters.eventName, within))
		: undefined
}

/**
 * Filter equality for the acquisition columns: `WEB_ANALYTICS_UNSET` means "the
 * column is empty" (the group the breakdown emits under that name), anything
 * else is an exact match.
 */
const acquisitionEq = (column: CH.Expr<string>, value: string) =>
	column.eq(value === WEB_ANALYTICS_UNSET ? "" : value)

/**
 * The `traffic` predicate, or nothing at all for `all`.
 *
 * No `exclude` arm, unlike every other dimension in {@link replaysWhere}: the
 * facet branches narrow *within* the chosen population rather than offering to
 * leave it, because "which countries do my human visitors come from" is the
 * question, and a country list that silently reincluded crawlers when you
 * opened it would answer a different one.
 */
function trafficCondition($: ReplaysAccessor, filters: WebAnalyticsFilters): CH.Condition | undefined {
	if (filters.traffic === undefined || filters.traffic === "all") return undefined
	const isBot = isBotCond($.UserAgent)
	return filters.traffic === "bots" ? isBot : CH.not(isBot)
}

/**
 * WHERE conditions for `session_replays`.
 *
 * `exclude` drops one dimension's own equality filter so its facet branch
 * doesn't collapse to the single selected value — the sidebar has to keep
 * offering the alternatives.
 */
export function replaysWhere(
	$: ReplaysAccessor,
	filters: WebAnalyticsFilters,
	exclude?: WebAnalyticsFacetKey,
	/** Read sessions that started from here on instead of from `startTime`. */
	sessionsFrom?: CH.Expr<DateTime.Utc>,
): Array<CH.Condition | undefined> {
	// A facet branch drops its own dimension from the semi-joins; when that leaves
	// nothing to match on, the subquery isn't built at all.
	const [navigationFilter, eventFilter] = sessionMatchConditions($.SessionId, filters, exclude)
	const [referrerFilter, utmSourceFilter, utmMediumFilter, utmCampaignFilter] = acquisitionConditions(
		{
			referrerHost: $.ReferrerHost,
			utmSource: $.UtmSource,
			utmMedium: $.UtmMedium,
			utmCampaign: $.UtmCampaign,
		},
		filters,
		exclude,
	)

	return [
		$.OrgId.eq(orgIdParam),
		$.StartTime.gte(sessionsFrom ?? param.dateTime("startTime")),
		$.StartTime.lte(param.dateTime("endTime")),
		navigationFilter,
		referrerFilter,
		exclude === "country" ? undefined : CH.when(filters.country, (v: string) => $.Country.eq(v)),
		exclude === "deviceType" ? undefined : CH.when(filters.deviceType, (v: string) => $.DeviceType.eq(v)),
		exclude === "browserName"
			? undefined
			: CH.when(filters.browserName, (v: string) => $.BrowserName.eq(v)),
		exclude === "osName" ? undefined : CH.when(filters.osName, (v: string) => $.OsName.eq(v)),
		exclude === "language" ? undefined : CH.when(filters.language, (v: string) => $.Language.eq(v)),
		utmSourceFilter,
		utmMediumFilter,
		utmCampaignFilter,
		CH.when(filters.visitorType, (v: "new" | "returning") =>
			v === "new" ? $.VisitorIsNew.eq(1) : $.VisitorIsNew.eq(0),
		),
		trafficCondition($, filters),
		eventFilter,
	]
}

/**
 * The two filters that match a session by what happened in it, as semi-joins on `SessionId`:
 * the `host` / `pagePath` navigation filter, then the `eventName` filter.
 */
function sessionMatchConditions(
	sessionId: CH.Expr<string>,
	filters: WebAnalyticsFilters,
	exclude?: WebAnalyticsFacetKey,
	within?: SessionIdsQuery,
): readonly [CH.Condition | undefined, CH.Condition | undefined] {
	// `host` and `pagePath` both narrow through one navigation semi-join rather
	// than two, so a page filter and a site filter compose into "sessions that
	// viewed this path on this host" instead of two independent session sets.
	const wantsHost = filters.host !== undefined && exclude !== "host"
	const wantsPath = filters.pagePath !== undefined && exclude !== "entryPath" && exclude !== "exitPath"
	const navigationFilter =
		wantsHost || wantsPath
			? inSubquery(
					sessionId,
					navigationSessionsSubquery(
						filters,
						wantsHost && wantsPath ? undefined : wantsHost ? "host" : "pagePath",
						within,
					),
				)
			: undefined
	return [navigationFilter, eventSemiJoin(sessionId, filters, exclude, within)]
}

interface AcquisitionColumns {
	readonly referrerHost: CH.Expr<string>
	readonly utmSource: CH.Expr<string>
	readonly utmMedium: CH.Expr<string>
	readonly utmCampaign: CH.Expr<string>
}

/** The dimension columns of a {@link visitsSource} row a breakdown groups by. */
interface VisitColumns extends AcquisitionColumns {
	readonly host: CH.Expr<string>
	readonly entryPath: CH.Expr<string>
	readonly exitPath: CH.Expr<string>
	readonly country: CH.Expr<string>
	readonly deviceType: CH.Expr<string>
	readonly browserName: CH.Expr<string>
	readonly osName: CH.Expr<string>
	readonly language: CH.Expr<string>
}

/** The referrer and UTM filters, in that order, each dropped when it is the excluded facet. */
function acquisitionConditions(
	columns: AcquisitionColumns,
	filters: WebAnalyticsFilters,
	exclude?: WebAnalyticsFacetKey,
): readonly [
	CH.Condition | undefined,
	CH.Condition | undefined,
	CH.Condition | undefined,
	CH.Condition | undefined,
] {
	return [
		exclude === "referrerHost"
			? undefined
			: CH.when(filters.referrerHost, (v: string) => acquisitionEq(columns.referrerHost, v)),
		exclude === "utmSource"
			? undefined
			: CH.when(filters.utmSource, (v: string) => acquisitionEq(columns.utmSource, v)),
		exclude === "utmMedium"
			? undefined
			: CH.when(filters.utmMedium, (v: string) => acquisitionEq(columns.utmMedium, v)),
		exclude === "utmCampaign"
			? undefined
			: CH.when(filters.utmCampaign, (v: string) => acquisitionEq(columns.utmCampaign, v)),
	]
}

/** True when any filter can only be evaluated against `session_replays`. */
export function needsSessionSemiJoin(filters: WebAnalyticsFilters): boolean {
	return Boolean(
		filters.referrerHost ||
		filters.country ||
		filters.deviceType ||
		filters.browserName ||
		filters.osName ||
		filters.language ||
		filters.utmSource ||
		filters.utmMedium ||
		filters.utmCampaign ||
		filters.visitorType ||
		// `traffic` is a `session_replays` predicate like the rest: without it here,
		// filtering to humans would narrow sessions and visitors while page views —
		// read from the event source — kept counting crawler navigations.
		(filters.traffic !== undefined && filters.traffic !== "all"),
	)
}

/**
 * `SELECT SessionId FROM session_replays WHERE <visitor-level filters>` — the
 * semi-join that carries a `session_replays` dimension filter over to
 * `session_events`, mirroring how `sessionReplaysListQuery` semi-joins
 * `sessionEventMatchQuery` in the other direction.
 *
 * `host` and `pagePath` are deliberately left out, which also keeps this from
 * recursing into `navigationSessionsSubquery`: `session_events` filters both
 * directly off `Url`, and routing them through `session_replays` would silently
 * drop the sessions with no analytics block from the page-view numbers.
 * `eventName` is left out for the same reason — the event source applies it
 * directly via {@link eventSemiJoin}, so threading it through here would only
 * nest the same semi-join twice.
 */
function matchingSessionsSubquery(filters: WebAnalyticsFilters) {
	const sessionFilters = { ...filters, host: undefined, pagePath: undefined, eventName: undefined }
	const readsVisit =
		filters.country !== undefined ||
		filters.language !== undefined ||
		Arr.some(acquisitionConditions(ACQUISITION_PROBE, sessionFilters), (c) => c !== undefined)
	const sessions = from(Datasources.sessionReplays)
		.select(($) => ({ sessionId: $.SessionId }))
		.where(($) => [
			...replaysWhere($, sessionFilters),
			readsVisit ? $.VisitorIsNew.neq(VISITOR_IS_NEW_UNKNOWN) : undefined,
		])
		.groupBy("sessionId")
	// Referrer, UTM, country and language belong to a cookieless visit's first page: its later
	// loads match too.
	return readsVisit
		? fromUnion(
				unionAll(sessions, cookielessVisitSessionsQuery(sessionFilters)),
				"matching_sessions",
			).select(($) => ({ sessionId: $.sessionId }))
		: sessions
}

/** Column stand-ins for asking {@link acquisitionConditions} whether any acquisition filter is set. */
const ACQUISITION_PROBE: AcquisitionColumns = {
	referrerHost: CH.lit(""),
	utmSource: CH.lit(""),
	utmMedium: CH.lit(""),
	utmCampaign: CH.lit(""),
}

/**
 * The `session_replays` semi-join clause, appended to whichever page-view source
 * is in play. Source-independent — it matches on `SessionId`, which both tables
 * carry, so `navigationWhereRaw` and `navigationWhereRollup` share it.
 */
function replaysSemiJoin(sessionId: CH.Expr<string>, filters: WebAnalyticsFilters): CH.Condition | undefined {
	return needsSessionSemiJoin(filters)
		? inSubquery(sessionId, matchingSessionsSubquery(filters))
		: undefined
}

/**
 * A cookieless visitor's next page load joins the same visit when it starts within this long of
 * the visit's latest end: the SDK's own session idle timeout.
 */
const COOKIELESS_VISIT_GAP_MS = Num.multiply(30, 60_000)

function epochMs(ts: CH.Expr<DateTime.Utc>): CH.Expr<number> {
	return CH.toUInt64(compileFnCall<number>("toUnixTimestamp64Milli", ts))
}

function asFlag(cond: CH.Condition): CH.Expr<number> {
	return compileFnCall<number>("toUInt8", cond)
}

/** Whether any of a session's rows met `cond`; 1 when there is no condition. */
function matchFlag(cond: CH.Condition | undefined): CH.Expr<number> {
	return cond === undefined ? CH.lit(1) : CH.max_(asFlag(cond))
}

/**
 * `filters` as a facet branch reads them: without the facet's own filter, so the alternatives stay
 * listed. The same reading `replaysWhere` gives `exclude`, as a value, so facets whose
 * remaining filters agree can share one cookieless-visit pipeline.
 */
function withoutFacet(filters: WebAnalyticsFilters, exclude?: WebAnalyticsFacetKey): WebAnalyticsFilters {
	return exclude === undefined ? filters : { ...filters, [ownFilter(exclude)]: undefined }
}

/** The filter a facet branch leaves out: its own, or `pagePath` for the entry and exit pages. */
const ownFilter = (facet: WebAnalyticsFacetKey): keyof WebAnalyticsFilters =>
	facet === "entryPath" || facet === "exitPath" ? "pagePath" : facet

/**
 * Cookieless sessions as visits, one row each, in the shape of {@link visitsSource}. The cookieless
 * SDK keeps nothing on the device, so on a site that reloads per page every page load is its own
 * `SessionId`; the gateway's daily visitor id (a hash of IP and user agent) ties them together.
 * A visitor's session that starts within {@link COOKIELESS_VISIT_GAP_MS} of the latest end so far
 * continues the visit.
 *
 * Device, browser, OS and traffic come from the user agent the visitor id hashes, so they narrow
 * sessions. Country and language are read per request and can change within a visit, so like
 * referrer and UTM they are the visit's first page's; the page and event filters match any of its
 * pages. Those narrow visits.
 */
function cookielessSessionsQuery(filters: WebAnalyticsFilters, sessionsFrom?: CH.Expr<DateTime.Utc>) {
	// One row per session (its start, heartbeat and end rows folded), with the latest end among the
	// visitor's earlier sessions: 0 for the first, and an overlapping second tab stays in its visit.
	// The visitor id is the newest row's: the gateway derives it per request, so a session that
	// crosses UTC midnight or changes IP carries two, and it joins the visitor it ended as.
	const sessions = from(Datasources.sessionReplays)
		.select(($) => {
			const [pageMatch, eventMatch] = sessionMatchConditions(
				$.SessionId,
				filters,
				undefined,
				cookielessSessionIds(sessionsFrom),
			)
			const startMs = CH.min_(epochMs($.StartTime))
			// An ended row knows its duration; an open one its last heartbeat, else only its start.
			const endMs = CH.max_(
				CH.if_(
					$.DurationMs.isNotNull(),
					epochMs($.StartTime).add(assumeNotNull($.DurationMs)),
					epochMs(CH.coalesce($.LastActivityAt, $.StartTime)),
				),
			)
			const visitorId = CH.argMax($.VisitorId, $.Version)
			return {
				sessionId: $.SessionId,
				visitorId,
				startTime: CH.min_($.StartTime),
				startMs,
				endMs,
				priorEndMs: CH.over(
					CH.max_(endMs),
					CH.windowSpec({
						partitionBy: [visitorId],
						orderBy: [
							[startMs, "asc"],
							[$.SessionId, "asc"],
						],
						frame: CH.rowsBetween(CH.unboundedPreceding, CH.preceding(1)),
					}),
				),
				lastActivityAt: CH.max_(CH.coalesce($.LastActivityAt, $.StartTime)),
				pageViews: CH.max_($.PageViews),
				// Apart, since a visit can view the page in one page load and fire the event in another.
				pageMatched: matchFlag(pageMatch),
				eventMatched: matchFlag(eventMatch),
				userAgent: CH.any_($.UserAgent),
				host: CH.any_($.Host),
				entryPath: CH.any_($.EntryPath),
				exitPath: CH.argMax($.ExitPath, $.Version),
				referrerHost: CH.any_($.ReferrerHost),
				utmSource: CH.any_($.UtmSource),
				utmMedium: CH.any_($.UtmMedium),
				utmCampaign: CH.any_($.UtmCampaign),
				// Derived per request from the client IP, so the newest row's, as for the visitor id.
				country: CH.argMax($.Country, $.Version),
				language: CH.argMax($.Language, $.Version),
				ended: CH.argMax(asFlag($.DurationMs.isNotNull()), $.Version),
				deviceType: CH.any_($.DeviceType),
				browserName: CH.any_($.BrowserName),
				osName: CH.any_($.OsName),
			}
		})
		.where(($) => [
			...replaysWhere(
				$,
				{
					...filters,
					host: undefined,
					pagePath: undefined,
					eventName: undefined,
					referrerHost: undefined,
					utmSource: undefined,
					utmMedium: undefined,
					utmCampaign: undefined,
					country: undefined,
					language: undefined,
				},
				undefined,
				sessionsFrom,
			),
			$.VisitorIsNew.eq(VISITOR_IS_NEW_UNKNOWN),
			$.VisitorId.neq(""),
		])
		.groupBy("sessionId")

	// Each session numbered by the visits that started up to it: a visit starts where the gap since
	// the latest earlier end exceeds the idle timeout.
	return fromQuery(sessions, "cookieless_sessions").select(($) => ({
		sessionId: $.sessionId,
		visitorId: $.visitorId,
		startTime: $.startTime,
		startMs: $.startMs,
		endMs: $.endMs,
		lastActivityAt: $.lastActivityAt,
		pageViews: $.pageViews,
		pageMatched: $.pageMatched,
		eventMatched: $.eventMatched,
		userAgent: $.userAgent,
		host: $.host,
		entryPath: $.entryPath,
		exitPath: $.exitPath,
		referrerHost: $.referrerHost,
		utmSource: $.utmSource,
		utmMedium: $.utmMedium,
		utmCampaign: $.utmCampaign,
		country: $.country,
		ended: $.ended,
		deviceType: $.deviceType,
		browserName: $.browserName,
		osName: $.osName,
		language: $.language,
		visitIndex: CH.over(
			CH.sum(asFlag($.startMs.gt($.priorEndMs.add(COOKIELESS_VISIT_GAP_MS)))),
			CH.windowSpec({
				partitionBy: [$.visitorId],
				orderBy: [
					[$.startMs, "asc"],
					[$.sessionId, "asc"],
				],
				frame: CH.rowsBetween(CH.unboundedPreceding, CH.currentRow),
			}),
		),
	}))
}

/**
 * Every cookieless session in range. The page and event sets the cookieless pipeline matches
 * against are narrowed to these, so an org without cookieless traffic doesn't build them in full.
 */
function cookielessSessionIds(sessionsFrom?: CH.Expr<DateTime.Utc>): SessionIdsQuery {
	return from(Datasources.sessionReplays)
		.select(($) => ({ sessionId: $.SessionId }))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			$.StartTime.gte(sessionsFrom ?? param.dateTime("startTime")),
			$.StartTime.lte(param.dateTime("endTime")),
			$.VisitorIsNew.eq(VISITOR_IS_NEW_UNKNOWN),
		])
}

/** The cookieless visits that pass `filters`, one row each, in the shape of {@link visitsSource}. */
function cookielessVisitsQuery(filters: WebAnalyticsFilters, sessionsFrom?: CH.Expr<DateTime.Utc>) {
	return fromQuery(cookielessSessionsQuery(filters, sessionsFrom), "cookieless_numbered")
		.select(($) => ({
			key: CH.concat($.visitorId, CH.lit("#"), CH.toString_($.visitIndex)),
			visitorId: CH.any_($.visitorId),
			visitorIsNew: CH.lit(VISITOR_IS_NEW_UNKNOWN),
			startTime: CH.min_($.startTime),
			lastActivityAt: CH.max_($.lastActivityAt),
			// An open single page load's end is only its last heartbeat: 0, as an open cookie session.
			durationMs: CH.if_(
				CH.max_($.ended).eq(1).or(CH.count().gt(1)),
				CH.max_($.endMs).sub(CH.min_($.startMs)),
				CH.lit(0),
			),
			pageViews: CH.sum($.pageViews),
			userAgent: CH.any_($.userAgent),
			host: CH.argMin($.host, $.startMs),
			entryPath: CH.argMin($.entryPath, $.startMs),
			exitPath: CH.argMax($.exitPath, $.endMs),
			referrerHost: CH.argMin($.referrerHost, $.startMs),
			utmSource: CH.argMin($.utmSource, $.startMs),
			utmMedium: CH.argMin($.utmMedium, $.startMs),
			utmCampaign: CH.argMin($.utmCampaign, $.startMs),
			country: CH.argMin($.country, $.startMs),
			deviceType: CH.any_($.deviceType),
			browserName: CH.any_($.browserName),
			osName: CH.any_($.osName),
			language: CH.argMin($.language, $.startMs),
		}))
		.groupBy("key")
		.having(($) => visitConditions($, filters))
}

/** The `SessionId`s of the cookieless visits that pass `filters`, read as {@link cookielessVisitsQuery} reads them. */
function cookielessVisitSessionsQuery(filters: WebAnalyticsFilters) {
	const visits = fromQuery(cookielessSessionsQuery(filters), "cookieless_numbered")
		.select(($) => ({
			key: CH.concat($.visitorId, CH.lit("#"), CH.toString_($.visitIndex)),
			sessionIds: CH.groupUniqArray($.sessionId),
		}))
		.groupBy("key")
		.having(($) => visitConditions($, filters))
	return fromQuery(visits, "cookieless_visit_sessions").select(($) => ({
		sessionId: CH.arrayJoin($.sessionIds),
	}))
}

const VISIT_ALIAS = "visit"

/** Each cookieless session's visit key, numbered as {@link cookielessVisitsQuery} numbers them. */
function cookielessVisitKeysQuery(filters: WebAnalyticsFilters) {
	// Page and event filters narrow the page views themselves, not which page loads form a visit.
	const numbering = { ...filters, pagePath: undefined, eventName: undefined }
	return fromQuery(cookielessSessionsQuery(numbering), "cookieless_numbered").select(($) => ({
		sessionId: $.sessionId,
		visitKey: CH.concat($.visitorId, CH.lit("#"), CH.toString_($.visitIndex)),
	}))
}

/**
 * Page views' sessions: a cookieless visit counts once rather than once per page load. Rows with no
 * visit key (cookie sessions, read through a LEFT JOIN) count by their own `SessionId`.
 */
function visitCount(sessionId: CH.Expr<string>, visit: { readonly visitKey: CH.Expr<string | null> }) {
	const visitKey = CH.coalesce(visit.visitKey, CH.lit(""))
	return CH.uniq(CH.if_(visitKey.neq(""), visitKey, sessionId))
}

interface NumberedSessionColumns extends AcquisitionColumns {
	readonly startMs: CH.Expr<number>
	readonly country: CH.Expr<string>
	readonly language: CH.Expr<string>
	readonly pageMatched: CH.Expr<number>
	readonly eventMatched: CH.Expr<number>
}

/**
 * The visit-level filters: a page or event matched on one of its pages, referrer, UTM, country and
 * language of its first.
 */
function visitConditions($: NumberedSessionColumns, filters: WebAnalyticsFilters) {
	return [
		CH.max_($.pageMatched).eq(1),
		CH.max_($.eventMatched).eq(1),
		...acquisitionConditions(
			{
				referrerHost: CH.argMin($.referrerHost, $.startMs),
				utmSource: CH.argMin($.utmSource, $.startMs),
				utmMedium: CH.argMin($.utmMedium, $.startMs),
				utmCampaign: CH.argMin($.utmCampaign, $.startMs),
			},
			filters,
		),
		CH.when(filters.country, (v: string) => CH.argMin($.country, $.startMs).eq(v)),
		CH.when(filters.language, (v: string) => CH.argMin($.language, $.startMs).eq(v)),
	]
}

/**
 * The rows every session-level query on the page aggregates: each session's raw
 * `session_replays` rows as before (still one per version until a merge, hence `uniq(key)`),
 * plus one row per cookieless visit from {@link cookielessVisitsQuery}. `key` is the `SessionId`
 * or the visit.
 */
function visitsSource(filters: WebAnalyticsFilters, sessionsFrom?: CH.Expr<DateTime.Utc>) {
	return fromUnion(
		unionAll(
			cookieSessionsQuery(filters, undefined, sessionsFrom),
			cookielessVisitsQuery(filters, sessionsFrom),
		),
		"visits",
	)
}

/** The non-cookieless `session_replays` rows, in the shape of {@link visitsSource}. */
function cookieSessionsQuery(
	filters: WebAnalyticsFilters,
	exclude?: WebAnalyticsFacetKey,
	sessionsFrom?: CH.Expr<DateTime.Utc>,
) {
	return from(Datasources.sessionReplays)
		.select(($) => ({
			key: $.SessionId,
			visitorId: $.VisitorId,
			visitorIsNew: $.VisitorIsNew,
			startTime: $.StartTime,
			lastActivityAt: CH.coalesce($.LastActivityAt, $.StartTime),
			durationMs: CH.ifNull($.DurationMs, CH.lit(0)),
			pageViews: $.PageViews,
			userAgent: $.UserAgent,
			host: $.Host,
			entryPath: $.EntryPath,
			exitPath: $.ExitPath,
			referrerHost: $.ReferrerHost,
			utmSource: $.UtmSource,
			utmMedium: $.UtmMedium,
			utmCampaign: $.UtmCampaign,
			country: $.Country,
			deviceType: $.DeviceType,
			browserName: $.BrowserName,
			osName: $.OsName,
			language: $.Language,
		}))
		.where(($) => [
			...replaysWhere($, filters, exclude, sessionsFrom),
			$.VisitorIsNew.neq(VISITOR_IS_NEW_UNKNOWN),
		])
}

/**
 * The `eventName` filter on the page-view queries: the sessions that fired the event, plus every
 * page load of a cookieless visit that fired it in one of them, as the session-level queries count.
 */
function visitEventSemiJoin(
	sessionId: CH.Expr<string>,
	filters: WebAnalyticsFilters,
): CH.Condition | undefined {
	const fired = eventSemiJoin(sessionId, filters)
	return Option.getOrUndefined(
		Option.map(Option.fromUndefinedOr(fired), (fired) =>
			CH.or(
				fired,
				inSubquery(
					sessionId,
					cookielessVisitSessionsQuery({ ...filters, host: undefined, pagePath: undefined }),
				),
			),
		),
	)
}

/** WHERE conditions for the page-view queries over raw `session_events`. */
function navigationWhereRaw(
	$: EventsAccessor,
	filters: WebAnalyticsFilters,
): Array<CH.Condition | undefined> {
	return [
		...navigationConditionsRaw($, filters),
		replaysSemiJoin($.SessionId, filters),
		visitEventSemiJoin($.SessionId, filters),
	]
}

/** WHERE conditions for the page-view queries over the `product_events` rollup. */
function navigationWhereRollup(
	$: ProductEventsAccessor,
	filters: WebAnalyticsFilters,
): Array<CH.Condition | undefined> {
	return [
		...navigationConditionsRollup($, filters),
		replaysSemiJoin($.SessionId, filters),
		visitEventSemiJoin($.SessionId, filters),
	]
}

export interface WebAnalyticsSummaryOutput {
	/** Distinct persistent browser ids. 0 when no session carries the analytics block. */
	readonly visitors: number
	/** Distinct sessions — the denominator the UI compares `visitors` against. */
	readonly sessions: number
	/** Sessions whose visitor id had never been seen before, per the client's assertion. */
	readonly newSessions: number
	/**
	 * Sessions with at most one page view, **among identified sessions only** —
	 * divide by `identifiedSessions`, not `sessions`. See the query for why.
	 */
	readonly bouncedSessions: number
	/** Sessions carrying a VisitorId, i.e. the analytics-block coverage numerator. */
	readonly identifiedSessions: number
	/** Cookieless sessions: their visitor history is unknown, so neither new nor returning. */
	readonly unknownHistorySessions: number
	/** Mean wall-clock session duration in ms over sessions that ended. */
	readonly avgDurationMs: number
	/**
	 * Sessions whose `UserAgent` identifies a crawler, headless browser or other
	 * non-human agent — see {@link isBotCond}.
	 *
	 * Counted inside whatever the filters already select, like every other field
	 * here, so under `traffic: 'humans'` it is 0 and under `'bots'` it equals
	 * `sessions`. The share it is read as is only meaningful against the default
	 * `all`, and the tile that draws it says so rather than reporting 0%.
	 */
	readonly botSessions: number
}

/**
 * One row of headline numbers over `session_replays`.
 *
 * Page views are absent on purpose — they come from
 * {@link webAnalyticsPageviewsTimeseriesQuery}, whose coverage is far wider than
 * this table's `PageViews` column. Summing `PageViews` here would also
 * double-count across the v1/v2 rows of an un-merged session.
 *
 * `bouncedSessions` is gated on `VisitorId != ''` — the same predicate as
 * `identifiedSessions`, and load-bearing rather than decorative. `PageViews` is
 * part of the migration-0011 analytics block, so a session from an older SDK
 * build reports `PageViews = 0`; counting those as bounces reported a **100%
 * bounce rate** for an org whose top-pages panel, read from `session_events` on
 * the very same page, plainly showed multi-page sessions. Bounce is only
 * measurable over the population that reports page views, so the numerator and
 * the denominator (`identifiedSessions`) are both confined to it.
 *
 * Within that population `PageViews <= 1` rather than `= 1`, so a session whose
 * only row is still the v1 start row counts as a bounce instead of vanishing
 * from both sides of the ratio.
 *
 * It is counted as "identified, minus those with a page view above one" rather
 * than directly, because `session_replays` is a `ReplacingMergeTree(Version)`
 * whose v1 start row and v2 end row coexist until a merge. A direct
 * `uniqIf(SessionId, PageViews <= 1)` matches a session if ANY visible version
 * satisfies it, so every multi-page session was a bounce for as long as its
 * start row survived — the same class of error the `avgDurationMs` predicate
 * already guards against.
 */
/** `VisitorIsNew` the gateway writes for cookieless visitors, whose history it cannot know. */
export const VISITOR_IS_NEW_UNKNOWN = 2

export function webAnalyticsSummaryQuery(
	filters: WebAnalyticsFilters = {},
): CHQuery<ColumnDefs, WebAnalyticsSummaryOutput> {
	return visitsSource(filters)
		.select(($) => ({
			visitors: CH.uniqIf($.visitorId, $.visitorId.neq("")),
			sessions: CH.uniq($.key),
			newSessions: CH.uniqIf($.key, $.visitorIsNew.eq(1)),
			bouncedSessions: CH.uniqIf($.key, $.visitorId.neq("")).sub(
				CH.uniqIf($.key, $.pageViews.gt(1).and($.visitorId.neq(""))),
			),
			identifiedSessions: CH.uniqIf($.key, $.visitorId.neq("")),
			unknownHistorySessions: CH.uniqIf(
				$.key,
				$.visitorIsNew.eq(VISITOR_IS_NEW_UNKNOWN).and($.visitorId.neq("")),
			),
			botSessions: CH.uniqIf($.key, isBotCond($.userAgent)),
			// avgIf over ended rows only: an open session (the v1 row) reads 0.
			avgDurationMs: CH.round_(finiteOrZero(CH.avgIf($.durationMs, $.durationMs.gt(0)))),
		}))
		.format("JSON")
}

export interface WebAnalyticsLiveOpts extends WebAnalyticsFilters {
	/** Activity recency that counts as "now". Defaults to {@link SESSION_LIVE_WINDOW_SECONDS}. */
	readonly windowSeconds?: number
}

export interface WebAnalyticsLiveOutput {
	/** Distinct visitor ids currently active. 0 when no session carries the analytics block. */
	readonly visitors: number
	/** Distinct sessions currently active — the fallback readout for orgs with no visitor ids. */
	readonly sessions: number
}

/**
 * Visitors on the site right now: sessions whose last activity lands inside the
 * trailing window.
 *
 * Recency is `LastActivityAt`, not `StartTime`. `StartTime` alone would answer
 * "sessions that *began* in the last five minutes", which drops every visitor
 * who has been reading one page for six — the exact population a live counter
 * exists to show. `LastActivityAt` is heartbeat-refreshed, and NULL on the v1
 * row of a session whose end has not landed yet, so it coalesces to `StartTime`
 * rather than dropping that session.
 *
 * The `StartTime` bounds still come from the caller and still prune partitions;
 * they are a lookback floor, not the recency test. A session that started
 * before the floor and is still active is missed, so the floor belongs a long
 * way back — see `LIVE_LOOKBACK_SECONDS` in the registry.
 */
export function webAnalyticsLiveQuery(
	opts: WebAnalyticsLiveOpts = {},
): CHQuery<ColumnDefs, WebAnalyticsLiveOutput> {
	const windowSeconds = opts.windowSeconds ?? SESSION_LIVE_WINDOW_SECONDS
	return visitsSource(opts)
		.select(($) => ({
			visitors: CH.uniqIf($.visitorId, $.visitorId.neq("")),
			sessions: CH.uniq($.key),
		}))
		.where(($) => [
			$.lastActivityAt.gte(CH.intervalSub(CH.toDateTime(utcSecondsParam("endTime")), windowSeconds)),
		])
		.format("JSON")
}

export interface WebAnalyticsTimeseriesOpts extends WebAnalyticsFilters {
	readonly bucketSeconds?: number | undefined
}

export interface WebAnalyticsTimeseriesOutput {
	readonly bucket: DateTime.Utc
	readonly visitors: number
	readonly sessions: number
	readonly newSessions: number
	/** Bounces **within `identifiedSessions`**. Divide by that, never by `sessions`. */
	readonly bouncedSessions: number
	/** The per-bucket coverage denominator, and the bounce-rate denominator. */
	readonly identifiedSessions: number
	/** Cookieless sessions: their visitor history is unknown, so neither new nor returning. */
	readonly unknownHistorySessions: number
	readonly avgDurationMs: number
}

/**
 * Visitors / sessions / new sessions per bucket, from `session_replays`.
 *
 * Bucketed on `StartTime`, so a session lands in the bucket it began in rather
 * than being smeared across the buckets it spanned. That matches how every
 * comparable product counts a session and keeps the branch a flat aggregate.
 *
 * `bouncedSessions` / `identifiedSessions` / `avgDurationMs` are the per-bucket
 * counterparts of the same three numbers in {@link webAnalyticsSummaryQuery},
 * with **identical predicates** — the KPI strip draws a sparkline from these
 * under a headline it takes from the summary, and any divergence between the two
 * shows up on screen as a trend line that contradicts the number above it. In
 * particular `bouncedSessions` keeps the `VisitorId != ''` gate: `PageViews` is
 * part of the migration-0011 analytics block, so without it every bucket of an
 * older SDK build's traffic reports a 100% bounce rate. See that query's doc
 * comment for the full account.
 *
 * All three ride the existing scan and `GROUP BY bucket`, so they cost nothing
 * beyond the three extra aggregate states.
 */
export function webAnalyticsTimeseriesQuery(
	opts: WebAnalyticsTimeseriesOpts = {},
): CHQuery<ColumnDefs, WebAnalyticsTimeseriesOutput> {
	const bucketSeconds = opts.bucketSeconds ?? 3600
	return visitsSource(opts)
		.select(($) => ({
			bucket: CH.toStartOfInterval($.startTime, bucketSeconds),
			visitors: CH.uniqIf($.visitorId, $.visitorId.neq("")),
			sessions: CH.uniq($.key),
			newSessions: CH.uniqIf($.key, $.visitorIsNew.eq(1)),
			bouncedSessions: CH.uniqIf($.key, $.visitorId.neq("")).sub(
				CH.uniqIf($.key, $.pageViews.gt(1).and($.visitorId.neq(""))),
			),
			identifiedSessions: CH.uniqIf($.key, $.visitorId.neq("")),
			unknownHistorySessions: CH.uniqIf(
				$.key,
				$.visitorIsNew.eq(VISITOR_IS_NEW_UNKNOWN).and($.visitorId.neq("")),
			),
			// Same as the summary: ended rows only.
			avgDurationMs: CH.round_(finiteOrZero(CH.avgIf($.durationMs, $.durationMs.gt(0)))),
		}))
		.groupBy("bucket")
		.orderBy(["bucket", "asc"])
		.format("JSON")
}

export interface WebAnalyticsPageviewsTimeseriesOpts extends WebAnalyticsFilters {
	readonly bucketSeconds?: number | undefined
}

export interface WebAnalyticsPageviewsTimeseriesOutput {
	readonly bucket: DateTime.Utc
	readonly pageViews: number
	readonly sessions: number
}

/**
 * Page views per bucket from navigation rows — a plain `count()`, since both
 * sources are append-only MergeTrees with no duplicate rows to guard against.
 *
 * Its own query rather than a branch of {@link webAnalyticsTimeseriesQuery}
 * because it reads a different table with a different time column and a
 * narrower filter surface.
 */
export function webAnalyticsPageviewsTimeseriesQuery(
	opts: WebAnalyticsPageviewsTimeseriesOpts = {},
): CHQuery<ColumnDefs, WebAnalyticsPageviewsTimeseriesOutput> {
	const bucketSeconds = opts.bucketSeconds ?? 3600
	return opts.useProductEvents
		? from(Datasources.productEvents, "e")
				.leftJoinQuery(cookielessVisitKeysQuery(opts), VISIT_ALIAS, (e, v) =>
					e.SessionId.eq(v.sessionId),
				)
				.select(($) => ({
					bucket: CH.toStartOfInterval($.Timestamp, bucketSeconds),
					pageViews: CH.count(),
					sessions: visitCount($.SessionId, $[VISIT_ALIAS]),
				}))
				.where(($) => navigationWhereRollup($, opts))
				.groupBy("bucket")
				.orderBy(["bucket", "asc"])
				.format("JSON")
		: from(Datasources.sessionEvents, "e")
				.leftJoinQuery(cookielessVisitKeysQuery(opts), VISIT_ALIAS, (e, v) =>
					e.SessionId.eq(v.sessionId),
				)
				.select(($) => ({
					bucket: CH.toStartOfInterval($.Timestamp, bucketSeconds),
					pageViews: CH.count(),
					sessions: visitCount($.SessionId, $[VISIT_ALIAS]),
				}))
				.where(($) => navigationWhereRaw($, opts))
				.groupBy("bucket")
				.orderBy(["bucket", "asc"])
				.format("JSON")
}

export interface WebAnalyticsPagesOpts extends WebAnalyticsFilters {
	readonly limit?: number | undefined
}

export interface WebAnalyticsPagesOutput {
	readonly host: string
	readonly pagePath: string
	readonly pageViews: number
	readonly sessions: number
}

/**
 * Most-viewed pages, grouped by host + pathname.
 *
 * The pathname is the pathname only — query string and fragment are already
 * excluded, on both paths — so grouping on it cannot leak query-parameter PII
 * into a dimension list. Rows whose Url failed to parse (host = '') are dropped
 * rather than collapsed into a blank row.
 *
 * On the rollup this is where the double `domain()`/`path()` evaluation goes
 * away entirely: the raw form parses the URL once in the SELECT, once more in
 * the WHERE, for all ~13x the rows it needed to read.
 */
export function webAnalyticsPagesQuery(
	opts: WebAnalyticsPagesOpts = {},
): CHQuery<ColumnDefs, WebAnalyticsPagesOutput> {
	const limit = opts.limit ?? 100
	return opts.useProductEvents
		? from(Datasources.productEvents, "e")
				.leftJoinQuery(cookielessVisitKeysQuery(opts), VISIT_ALIAS, (e, v) =>
					e.SessionId.eq(v.sessionId),
				)
				.select(($) => ({
					host: $.Host,
					pagePath: $.PagePath,
					pageViews: CH.count(),
					sessions: visitCount($.SessionId, $[VISIT_ALIAS]),
				}))
				.where(($) => [...navigationWhereRollup($, opts), $.Host.neq("")])
				.groupBy("host", "pagePath")
				.orderBy(["pageViews", "desc"])
				.limit(limit)
				.format("JSON")
		: from(Datasources.sessionEvents, "e")
				.leftJoinQuery(cookielessVisitKeysQuery(opts), VISIT_ALIAS, (e, v) =>
					e.SessionId.eq(v.sessionId),
				)
				.select(($) => ({
					host: CH.domain_($.Url),
					pagePath: CH.path_($.Url),
					pageViews: CH.count(),
					sessions: visitCount($.SessionId, $[VISIT_ALIAS]),
				}))
				.where(($) => [...navigationWhereRaw($, opts), CH.domain_($.Url).neq("")])
				.groupBy("host", "pagePath")
				.orderBy(["pageViews", "desc"])
				.limit(limit)
				.format("JSON")
}

export interface WebAnalyticsEntryPagesOpts extends WebAnalyticsFilters {
	/**
	 * Only sessions entering on one of these paths, matched with repeated slashes collapsed, so
	 * `/docs/` also finds `/docs//`. Values are inlined as escaped literals.
	 */
	readonly entryPaths?: ReadonlyArray<string>
	readonly limit?: number
}

export interface WebAnalyticsEntryPagesOutput {
	readonly host: string
	readonly entryPath: string
	readonly sessions: number
	/** Bounces among identified sessions; divide by `identifiedSessions` (see the summary query). */
	readonly bouncedSessions: number
	readonly identifiedSessions: number
}

/**
 * Sessions per landing page (host + `EntryPath`), with the bounce counts the summary query uses.
 * `EntryPath` is part of the analytics block, so older SDK builds land on `''` and are dropped.
 */
export function webAnalyticsEntryPagesQuery(
	opts: WebAnalyticsEntryPagesOpts = {},
): CHQuery<ColumnDefs, WebAnalyticsEntryPagesOutput> {
	return visitsSource(opts)
		.select(($) => ({
			host: $.host,
			entryPath: $.entryPath,
			sessions: CH.uniq($.key),
			bouncedSessions: CH.uniqIf($.key, $.visitorId.neq("")).sub(
				CH.uniqIf($.key, $.pageViews.gt(1).and($.visitorId.neq(""))),
			),
			identifiedSessions: CH.uniqIf($.key, $.visitorId.neq("")),
		}))
		.where(($) => [
			$.entryPath.neq(""),
			Option.getOrUndefined(
				Option.map(Option.fromUndefinedOr(opts.entryPaths), (entryPaths) =>
					CH.inList(
						compileFnCall<string>("replaceRegexpAll", $.entryPath, "/{2,}", "/"),
						Arr.map(entryPaths, Str.replace(/\/{2,}/g, "/")),
					),
				),
			),
		])
		.groupBy("host", "entryPath")
		.orderBy(["sessions", "desc"])
		.limit(opts.limit ?? 1000)
		.format("JSON")
}

export interface WebAnalyticsEventsOpts extends WebAnalyticsFilters {
	readonly limit?: number | undefined
}

export interface WebAnalyticsEventsOutput {
	readonly name: string
	readonly events: number
	readonly sessions: number
}

/**
 * Most-fired `track()` events by name — `count()` of firings and the distinct
 * sessions that fired each, over the custom rows of the page-view source.
 *
 * `host` / `pagePath` narrow to events fired *on* that page, the same reading as
 * the Pages query; the `session_replays` dimensions reach it through the semi-join.
 * Its own `eventName` filter is excluded — this is the breakdown that filter is
 * picked from, and the alternatives have to stay listed beside the selection.
 *
 * A customer's `track('$pageview')` shows up here as an event called `$pageview`
 * on purpose: `Kind` / `Type` is the discriminator, never the name. Empty names
 * cannot reach the table (the SDK trims and drops them) but are guarded anyway so
 * a malformed row can never render as a blank first line.
 */
export function webAnalyticsEventsQuery(
	opts: WebAnalyticsEventsOpts = {},
): CHQuery<ColumnDefs, WebAnalyticsEventsOutput> {
	const limit = opts.limit ?? 100
	return opts.useProductEvents
		? from(Datasources.productEvents)
				.select(($) => ({
					name: $.EventName,
					events: CH.count(),
					sessions: CH.uniq($.SessionId),
				}))
				.where(($) => [
					...eventConditionsRollup($, opts, CUSTOM),
					replaysSemiJoin($.SessionId, opts),
					$.EventName.neq(""),
				])
				.groupBy("name")
				.orderBy(["events", "desc"])
				.limit(limit)
				.format("JSON")
		: from(Datasources.sessionEvents)
				.select(($) => ({
					name: $.Message,
					events: CH.count(),
					sessions: CH.uniq($.SessionId),
				}))
				.where(($) => [
					...eventConditionsRaw($, opts, CUSTOM),
					replaysSemiJoin($.SessionId, opts),
					$.Message.neq(""),
				])
				.groupBy("name")
				.orderBy(["events", "desc"])
				.limit(limit)
				.format("JSON")
}

export type WebAnalyticsBreakdownsOpts = WebAnalyticsFilters & {
	/** Rows per dimension. Defaults to 50 — enough for a sidebar, small enough to stay cheap. */
	readonly limitPerDimension?: number | undefined
}

export type WebAnalyticsBreakdownsOutput = FacetOutput

/**
 * Every audience and acquisition dimension in one round trip, shaped
 * `{ name, count, facetType }` like the other facet queries so the web side can
 * decode it with the shared `extractFacets` helper.
 *
 * Two rules per branch, both inherited from `sessionReplaysFacetsQuery`:
 * `.neq("")` drops sessions that never populated the column (so a dimension
 * nobody sends renders as empty rather than as one giant blank row), and the
 * branch excludes its own filter so selecting a value leaves the alternatives
 * visible.
 *
 * The four acquisition dimensions are the exception to the first rule: there
 * the empty group *is* the answer — direct traffic for the referrer, an
 * untagged visit for UTM — and it is usually the largest bucket, so hiding it
 * made every share figure on the card a share of the wrong total. Those
 * branches emit it as `WEB_ANALYTICS_UNSET` so it can be selected as a filter.
 * (An empty referrer also covers internal navigation and `Referrer-Policy`
 * suppression; the UI still labels it "Direct", the way every analytics
 * product does.)
 */
interface BreakdownFacet {
	readonly facetType: WebAnalyticsFacetKey
	readonly column: keyof VisitColumns
	/** `keep` reports the empty group as `WEB_ANALYTICS_UNSET`, `drop` leaves it out. */
	readonly empty: "drop" | "keep"
}

const BREAKDOWN_FACETS: Arr.NonEmptyReadonlyArray<BreakdownFacet> = [
	{ facetType: "referrerHost", column: "referrerHost", empty: "keep" },
	{ facetType: "country", column: "country", empty: "drop" },
	{ facetType: "deviceType", column: "deviceType", empty: "drop" },
	{ facetType: "browserName", column: "browserName", empty: "drop" },
	{ facetType: "osName", column: "osName", empty: "drop" },
	{ facetType: "language", column: "language", empty: "drop" },
	{ facetType: "utmSource", column: "utmSource", empty: "keep" },
	{ facetType: "utmMedium", column: "utmMedium", empty: "keep" },
	{ facetType: "utmCampaign", column: "utmCampaign", empty: "keep" },
	{ facetType: "entryPath", column: "entryPath", empty: "drop" },
	{ facetType: "exitPath", column: "exitPath", empty: "drop" },
	{ facetType: "host", column: "host", empty: "drop" },
]

const replaysVisitColumns = ($: ReplaysAccessor): VisitColumns => ({
	referrerHost: $.ReferrerHost,
	utmSource: $.UtmSource,
	utmMedium: $.UtmMedium,
	utmCampaign: $.UtmCampaign,
	host: $.Host,
	entryPath: $.EntryPath,
	exitPath: $.ExitPath,
	country: $.Country,
	deviceType: $.DeviceType,
	browserName: $.BrowserName,
	osName: $.OsName,
	language: $.Language,
})

const facetName = (facet: BreakdownFacet, $: VisitColumns): CH.Expr<string> =>
	facet.empty === "keep"
		? CH.if_($[facet.column].eq(""), CH.lit(WEB_ANALYTICS_UNSET), $[facet.column])
		: $[facet.column]

const sqlString = (value: string) => `'${Str.replaceAll("'", "\\'")(Str.replaceAll("\\", "\\\\")(value))}'`

/** {@link facetName} as SQL over the cookieless visit columns read under `alias`. */
const facetNameSql = (facet: BreakdownFacet, alias: string): string => {
	const column = `${alias}.${facet.column}`
	return facet.empty === "keep"
		? `if(${column} = '', ${sqlString(WEB_ANALYTICS_UNSET)}, ${column})`
		: column
}

export function webAnalyticsBreakdownsQuery(
	opts: WebAnalyticsBreakdownsOpts = {},
): CHQuery<ColumnDefs, WebAnalyticsBreakdownsOutput> {
	const limit = opts.limitPerDimension ?? 50

	// Non-cookieless sessions: one branch per facet over `session_replays`, as before. Uncut, so a
	// value's cookie and cookieless counts add up before the ranking below takes the top `limit`.
	// uniq(SessionId), not count(): the v1/v2 rows of an un-merged session would weight it twice.
	const sessionBranches = Arr.map(BREAKDOWN_FACETS, (facet) =>
		from(Datasources.sessionReplays)
			.select(($) => ({
				name: facetName(facet, replaysVisitColumns($)),
				count: CH.uniq($.SessionId),
				facetType: CH.rawExpr<string>(`'${facet.facetType}'`, T.string),
			}))
			.where(($) => [
				...replaysWhere($, opts, facet.facetType),
				$.VisitorIsNew.neq(VISITOR_IS_NEW_UNKNOWN),
				facet.empty === "keep" ? undefined : replaysVisitColumns($)[facet.column].neq(""),
			])
			.groupBy("name"),
	)

	// Cookieless visits: one pipeline per distinct set of filters the facets read (one in total
	// without filters), its facets fanned out with arrayJoin.
	const facetGroups = Arr.groupBy(BREAKDOWN_FACETS, (facet): string => {
		const own = ownFilter(facet.facetType)
		return opts[own] === undefined ? "" : own
	})
	const visitBranches = Arr.map(Rec.values(facetGroups), (facets) => {
		const fanned = fromQuery(
			cookielessVisitsQuery(withoutFacet(opts, Arr.headNonEmpty(facets).facetType)),
			"cookieless_visits",
		).select(($) => ({
			key: $.key,
			facet: CH.untypedExpr(
				`arrayJoin([${Arr.join(
					Arr.map(
						facets,
						(facet) => `tuple('${facet.facetType}', ${facetNameSql(facet, "cookieless_visits")})`,
					),
					", ",
				)}])`,
			),
		}))
		return fromQuery(fanned, "cookieless_facets")
			.select(($) => ({
				name: CH.rawExpr<string>("tupleElement(cookieless_facets.facet, 2)", T.string),
				count: CH.uniq($.key),
				facetType: CH.rawExpr<string>("tupleElement(cookieless_facets.facet, 1)", T.string),
			}))
			.where(() => [CH.rawCond("tupleElement(cookieless_facets.facet, 2) != ''")])
			.groupBy("name", "facetType")
	})

	const totals = fromUnion(unionAll(...Arr.appendAll(sessionBranches, visitBranches)), "facet_counts")
		.select(($) => ({ name: $.name, facetType: $.facetType, count: CH.sum($.count) }))
		.groupBy("facetType", "name")

	const ranked = fromQuery(totals, "facet_totals").select(($) => ({
		name: $.name,
		count: $.count,
		facetType: $.facetType,
		rank: CH.over(
			CH.rawExpr<number>("row_number()", T.uint64),
			CH.windowSpec({
				partitionBy: [$.facetType],
				orderBy: [
					[$.count, "desc"],
					[$.name, "asc"],
				],
			}),
		),
	}))

	return fromQuery(ranked, "facet_ranked")
		.select(($) => ({ name: $.name, count: $.count, facetType: $.facetType }))
		.where(($) => [$.rank.lte(limit)])
		.orderBy(["facetType", "asc"], ["count", "desc"])
		.format("JSON")
}
