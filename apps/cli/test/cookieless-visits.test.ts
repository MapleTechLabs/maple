// Web analytics over cookieless sessions against a real ClickHouse engine (chDB). The cookieless
// SDK starts a new session per page load on a site that reloads per page, so session-level numbers
// group a visitor's page loads into visits. Every check runs before and after a merge, since
// `session_replays` keeps each session's start and end rows until one.

import { afterAll, beforeAll, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as CH from "@maple/query-engine/ch"
import { Array as Arr, Result, Schema, String as Str } from "effect"
import schemaSql from "@maple/local-server/schema/local-schema.sql" with { type: "text" }
import { Chdb } from "@maple/local-server/chdb"
import { decodeJsonEachRow } from "@maple/local-server/chdb-rows"
import { WEB_ANALYTICS_UNSET } from "@maple/domain/query-engine"
import { describeWithChdb } from "./libchdb-test-support"
import { run } from "./funnel-scenarios-support"

const ORG = "org_cookieless"
const PARAMS = { orgId: ORG, startTime: "2026-12-01 00:00:00", endTime: "2026-12-01 23:59:59" }

const quote = (value: string) => `'${value}'`
const at = (hour: number, minute: number) =>
	`2026-12-01 ${Str.padStart(2, "0")(String(hour))}:${Str.padStart(2, "0")(String(minute))}:00.000`

interface SessionRow {
	readonly org?: string
	readonly id: string
	readonly visitorId: string
	/** The visitor id on the end row, when the gateway derived another one by then (new UTC day, new IP). */
	readonly endVisitorId?: string
	/** Derived per request from the client IP, like the visitor id. */
	readonly country?: string
	readonly endCountry?: string
	/** Read per request from the browser, outside the visitor id. */
	readonly language?: string
	readonly endLanguage?: string
	readonly cookieless: boolean
	readonly start: readonly [number, number]
	/** Minutes the session lasted; absent while it is still open (start row only). */
	readonly minutes?: number
	readonly pageViews: number
	readonly referrerHost?: string
	readonly entryPath: string
	readonly exitPath: string
}

// The start row (version 1) and, once ended, the end row (version 2), as the gateway writes them.
// Both carry their write time as `LastActivityAt`: the start row a few milliseconds after the start.
const insertSession = (db: Chdb, s: SessionRow) => {
	const visitorIsNew = s.cookieless ? 2 : 1
	const country = s.country ?? "US"
	const language = s.language ?? "en-US"
	const row = (version: number, ended: boolean) => {
		const end = ended
			? `${quote(at(...s.start))} + INTERVAL ${s.minutes} MINUTE`
			: `${quote(at(...s.start))} + INTERVAL 20 MILLISECOND`
		return `(${quote(s.org ?? ORG)}, ${quote(s.id)}, ${quote(at(...s.start))}, ${ended ? end : "NULL"}, ${ended ? (s.minutes ?? 0) * 60_000 : "NULL"}, ${ended ? "'ended'" : "'active'"}, '', '', 'Mozilla/5.0', '', '', '', ${quote(ended ? (s.endCountry ?? country) : country)}, 'web', ${s.pageViews}, map(), ${version}, ${quote(ended ? (s.endVisitorId ?? s.visitorId) : s.visitorId)}, ${visitorIsNew}, ${quote(s.referrerHost ?? "")}, 'site.example', ${quote(s.entryPath)}, ${quote(ended ? s.exitPath : s.entryPath)}, ${end}, ${quote(ended ? (s.endLanguage ?? language) : language)})`
	}
	// One insert per row, as the gateway sends them: rows of one inserted block are deduplicated on write.
	const rows = s.minutes === undefined ? [row(1, false)] : [row(1, false), row(2, true)]
	for (const values of rows)
		db.exec(
			`INSERT INTO session_replays (OrgId, SessionId, StartTime, EndTime, DurationMs, Status, UserId, UrlInitial, UserAgent, BrowserName, OsName, DeviceType, Country, ServiceName, PageViews, ResourceAttributes, Version, VisitorId, VisitorIsNew, ReferrerHost, Host, EntryPath, ExitPath, LastActivityAt, Language) VALUES ${values}`,
		)
}

const insertNavigation = (db: Chdb, sessionId: string, time: readonly [number, number], path: string) =>
	db.exec(
		`INSERT INTO session_events (OrgId, SessionId, Timestamp, Seq, Type, Url) VALUES (${quote(ORG)}, ${quote(sessionId)}, ${quote(at(...time))}, 0, 'navigation', ${quote(`https://site.example${path}`)})`,
	)

const insertEvent = (db: Chdb, sessionId: string, time: readonly [number, number], name: string) =>
	db.exec(
		`INSERT INTO session_events (OrgId, SessionId, Timestamp, Seq, Type, Url, Message) VALUES (${quote(ORG)}, ${quote(sessionId)}, ${quote(at(...time))}, 1, 'custom', 'https://site.example/docs/a', ${quote(name)})`,
	)

// A second site with both kinds of session: two cookie sessions from US and one from DE, plus two
// cookieless visits from DE, so DE leads only once both kinds are counted.
const MIXED_ORG = "org_cookieless_mixed"
const MIXED: ReadonlyArray<SessionRow> = Arr.map(
	[
		["m-c1", "mc-1", false, "US"],
		["m-c2", "mc-2", false, "US"],
		["m-c3", "mc-3", false, "DE"],
		["m-l1", "ml-1", true, "DE"],
		["m-l2", "ml-2", true, "DE"],
	] as const,
	([id, visitorId, cookieless, country]) => ({
		org: MIXED_ORG,
		id,
		visitorId,
		cookieless,
		country,
		start: [9, 0] as const,
		minutes: 1,
		pageViews: 1,
		entryPath: "/",
		exitPath: "/",
	}),
)

const SESSIONS: ReadonlyArray<SessionRow> = [
	// A cookie session: one session, three pages, from google.
	{
		id: "c-1",
		visitorId: "cv",
		cookieless: false,
		start: [9, 0],
		minutes: 2,
		pageViews: 3,
		referrerHost: "google.com",
		entryPath: "/",
		exitPath: "/",
	},
	// cl-1, visit 1: three page loads a minute or two apart. Only the first carries the referrer.
	{
		id: "l-1a",
		visitorId: "cl-1",
		cookieless: true,
		start: [10, 0],
		minutes: 0.5,
		pageViews: 1,
		referrerHost: "google.com",
		entryPath: "/",
		exitPath: "/",
	},
	{
		id: "l-1b",
		visitorId: "cl-1",
		cookieless: true,
		start: [10, 1],
		minutes: 0.5,
		pageViews: 1,
		entryPath: "/docs",
		exitPath: "/docs",
	},
	{
		id: "l-1c",
		visitorId: "cl-1",
		cookieless: true,
		start: [10, 3],
		minutes: 0.5,
		pageViews: 1,
		entryPath: "/docs/a",
		exitPath: "/docs/a",
	},
	// cl-1, visit 2: back an hour later, one page.
	{
		id: "l-1d",
		visitorId: "cl-1",
		cookieless: true,
		start: [11, 0],
		minutes: 0.5,
		pageViews: 1,
		entryPath: "/blog",
		exitPath: "/blog",
	},
	// cl-2: one page load that has not ended.
	{
		id: "l-2a",
		visitorId: "cl-2",
		cookieless: true,
		start: [12, 0],
		pageViews: 1,
		entryPath: "/",
		exitPath: "/",
	},
	// cl-3: a long session, a short second tab inside it, then a page 29 minutes after the first ended
	// (32 after the second tab): the visit runs from its latest end, not its previous session's.
	{
		id: "l-3a",
		visitorId: "cl-3",
		cookieless: true,
		start: [14, 0],
		minutes: 40,
		pageViews: 1,
		entryPath: "/a",
		exitPath: "/a",
	},
	{
		id: "l-3b",
		visitorId: "cl-3",
		cookieless: true,
		start: [14, 35],
		minutes: 2,
		pageViews: 1,
		entryPath: "/b",
		exitPath: "/b",
	},
	{
		id: "l-3c",
		visitorId: "cl-3",
		cookieless: true,
		start: [15, 9],
		minutes: 1,
		pageViews: 1,
		entryPath: "/c",
		exitPath: "/c",
	},
	// cl-4: the first page load's IP changed before it ended (new id and country); the second
	// carries the new ones, and the browser language changed in between.
	{
		id: "l-4a",
		visitorId: "cl-4-before",
		endVisitorId: "cl-4",
		country: "US",
		endCountry: "DE",
		cookieless: true,
		start: [16, 0],
		minutes: 1,
		pageViews: 1,
		entryPath: "/e",
		exitPath: "/e",
	},
	{
		id: "l-4b",
		visitorId: "cl-4",
		country: "DE",
		language: "de-DE",
		cookieless: true,
		start: [16, 2],
		minutes: 1,
		pageViews: 1,
		entryPath: "/f",
		exitPath: "/f",
	},
]

const SummaryRow = Schema.Struct({
	visitors: Schema.Number,
	sessions: Schema.Number,
	newSessions: Schema.Number,
	bouncedSessions: Schema.Number,
	identifiedSessions: Schema.Number,
	unknownHistorySessions: Schema.Number,
	avgDurationMs: Schema.Number,
})
const decodeSummary = decodeJsonEachRow(SummaryRow)
const FacetRow = Schema.Struct({ name: Schema.String, count: Schema.Number, facetType: Schema.String })
const decodeFacets = decodeJsonEachRow(FacetRow)
const EntryRow = Schema.Struct({
	entryPath: Schema.String,
	sessions: Schema.Number,
	bouncedSessions: Schema.Number,
})
const decodeEntries = decodeJsonEachRow(EntryRow)
const BucketRow = Schema.Struct({ bucket: Schema.String, sessions: Schema.Number })
const PageviewBucketRow = Schema.Struct({
	bucket: Schema.String,
	pageViews: Schema.Number,
	sessions: Schema.Number,
})
const decodePageviewBuckets = decodeJsonEachRow(PageviewBucketRow)
const decodeBuckets = decodeJsonEachRow(BucketRow)

const PageRow = Schema.Struct({ pagePath: Schema.String, pageViews: Schema.Number, sessions: Schema.Number })
const decodePages = decodeJsonEachRow(PageRow)

const summary = (db: Chdb, filters: CH.WebAnalyticsFilters = {}) => {
	const [row] = decodeSummary(run(db, CH.compileUnsafe(CH.webAnalyticsSummaryQuery(filters), PARAMS).sql))
	return row
}

describeWithChdb("cookieless visits", () => {
	let root: string
	let db: Chdb

	beforeAll(() => {
		root = mkdtempSync(join(tmpdir(), "maple-cookieless-visits-"))
		db = Chdb.open({ dataDir: join(root, "data"), schemaSql })
		// Background merges would fold each session's rows before the first check reads them.
		db.exec("SYSTEM STOP MERGES session_replays")
		for (const s of [...SESSIONS, ...MIXED]) insertSession(db, s)
		insertNavigation(db, "l-1b", [10, 1], "/docs")
		// The same page again from the visit's next page load: two page views, one visit.
		insertNavigation(db, "l-1c", [10, 3], "/docs")
		insertEvent(db, "l-1c", [10, 3], "signup")
		insertNavigation(db, "l-1d", [11, 0], "/blog")
	})

	afterAll(() => {
		db.close()
		rmSync(root, { recursive: true, force: true })
	})

	const facetCounts = (filters: CH.WebAnalyticsFilters, facetType: string) =>
		Arr.sort(
			Arr.filterMap(
				decodeFacets(run(db, CH.compileUnsafe(CH.webAnalyticsBreakdownsQuery(filters), PARAMS).sql)),
				(f) => (f.facetType === facetType ? Result.succeed(`${f.name}=${f.count}`) : Result.failVoid),
			),
			Str.Order,
		)

	// Page views and event matching read raw `session_events` or, as the API prefers, the
	// `product_events` rollup its materialized view fills from them.
	const checks = (source: { readonly useProductEvents: boolean }) => {
		// A cookieless visitor's page loads count as one visit.
		expect(summary(db, source)).toEqual({
			visitors: 5,
			// c-1, cl-1's two visits, cl-2, cl-3 and cl-4 one visit each (not eleven page loads).
			sessions: 6,
			newSessions: 1,
			// cl-1's second visit and cl-2 saw one page each.
			bouncedSessions: 2,
			identifiedSessions: 6,
			unknownHistorySessions: 5,
			// c-1 2 min, cl-1 3.5 min then 0.5 min, cl-3 70 min, cl-4 3 min; cl-2 has not ended.
			avgDurationMs: (120_000 + 210_000 + 30_000 + 4_200_000 + 180_000) / 5,
		})

		// Acquisition filters read the visit's first page: cl-1's later loads came from google too.
		expect(summary(db, { ...source, referrerHost: "google.com" })?.sessions).toBe(2)
		expect(summary(db, { ...source, referrerHost: WEB_ANALYTICS_UNSET })?.sessions).toBe(4)
		const googlePages = decodePages(
			run(
				db,
				CH.compileUnsafe(CH.webAnalyticsPagesQuery({ ...source, referrerHost: "google.com" }), PARAMS)
					.sql,
			),
		)
		expect(Arr.map(googlePages, (p) => `${p.pagePath}=${p.sessions}`)).toEqual(["/docs=1"])

		// A country is the visit's first page's, from that page load's newest row.
		expect(summary(db, { ...source, country: "DE" })?.sessions).toBe(1)
		expect(summary(db, { ...source, country: "US" })?.sessions).toBe(5)
		expect(facetCounts(source, "country")).toEqual(["DE=1", "US=5"])
		// So is its language, though cl-4's second page load reported another.
		expect(summary(db, { ...source, language: "de-DE" })?.sessions).toBe(0)
		expect(summary(db, { ...source, language: "en-US" })?.sessions).toBe(6)
		expect(facetCounts(source, "language")).toEqual(["en-US=6"])

		// A page or event filter keeps the whole visit it happened in.
		expect(summary(db, { ...source, pagePath: "/docs" })).toMatchObject({
			sessions: 1,
			bouncedSessions: 0,
		})
		expect(summary(db, { ...source, eventName: "signup" })).toMatchObject({
			sessions: 1,
			bouncedSessions: 0,
		})
		// cl-1 viewed /docs in one page load and signed up in another.
		expect(summary(db, { ...source, pagePath: "/docs", eventName: "signup" })?.sessions).toBe(1)
		// Its second visit viewed /blog, but the signup was in the first.
		expect(summary(db, { ...source, pagePath: "/blog", eventName: "signup" })?.sessions).toBe(0)
		const signupPages = decodePages(
			run(
				db,
				CH.compileUnsafe(CH.webAnalyticsPagesQuery({ ...source, eventName: "signup" }), PARAMS).sql,
			),
		)
		expect(Arr.map(signupPages, (p) => `${p.pagePath}=${p.sessions}`)).toEqual(["/docs=1"])

		// Page views count the visit once however many of its page loads viewed the page.
		const pages = decodePages(run(db, CH.compileUnsafe(CH.webAnalyticsPagesQuery(source), PARAMS).sql))
		expect(Arr.map(pages, (p) => `${p.pagePath}=${p.pageViews}/${p.sessions}`)).toEqual([
			"/docs=2/1",
			"/blog=1/1",
		])
		const pageviewBuckets = decodePageviewBuckets(
			run(
				db,
				CH.compileUnsafe(
					CH.webAnalyticsPageviewsTimeseriesQuery({ ...source, bucketSeconds: 3600 }),
					PARAMS,
				).sql,
			),
		)
		expect(
			Arr.map(pageviewBuckets, (b) => `${Str.slice(11, 13)(b.bucket)}=${b.pageViews}/${b.sessions}`),
		).toEqual(["10=2/1", "11=1/1"])

		// Breakdowns count visits, with and without filters.
		expect(facetCounts(source, "referrerHost")).toEqual([`${WEB_ANALYTICS_UNSET}=4`, "google.com=2"])
		expect(facetCounts(source, "entryPath")).toEqual(["/=3", "/a=1", "/blog=1", "/e=1"])
		expect(facetCounts(source, "exitPath")).toEqual(["/=2", "/blog=1", "/c=1", "/docs/a=1", "/f=1"])
		expect(facetCounts({ ...source, referrerHost: "google.com" }, "entryPath")).toEqual(["/=2"])
		expect(facetCounts({ ...source, referrerHost: "google.com" }, "referrerHost")).toEqual([
			`${WEB_ANALYTICS_UNSET}=4`,
			"google.com=2",
		])
		expect(facetCounts({ ...source, pagePath: "/docs" }, "referrerHost")).toEqual(["google.com=1"])

		// The top values rank on cookie and cookieless counts together.
		const topCountry = decodeFacets(
			run(
				db,
				CH.compileUnsafe(CH.webAnalyticsBreakdownsQuery({ ...source, limitPerDimension: 1 }), {
					...PARAMS,
					orgId: MIXED_ORG,
				}).sql,
			),
		)
		expect(Arr.filter(topCountry, (f) => f.facetType === "country")).toMatchObject([
			{ name: "DE", count: 3 },
		])

		// Entry pages and the timeseries count visits.
		const entries = decodeEntries(
			run(db, CH.compileUnsafe(CH.webAnalyticsEntryPagesQuery(source), PARAMS).sql),
		)
		expect(Arr.findFirst(entries, (e) => e.entryPath === "/")).toMatchObject({
			_tag: "Some",
			value: { sessions: 3, bouncedSessions: 1 },
		})
		const buckets = decodeBuckets(
			run(
				db,
				CH.compileUnsafe(CH.webAnalyticsTimeseriesQuery({ ...source, bucketSeconds: 3600 }), PARAMS)
					.sql,
			),
		)
		expect(Arr.map(buckets, (b) => `${Str.slice(11, 13)(b.bucket)}=${b.sessions}`)).toEqual([
			"09=1",
			"10=1",
			"11=1",
			"12=1",
			"14=1",
			"16=1",
		])
	}

	const RAW = { useProductEvents: false }
	const ROLLUP = { useProductEvents: true }

	test("before a merge, with each session's start and end rows, over raw events", () => checks(RAW))
	test("before a merge, with each session's start and end rows, over the rollup", () => checks(ROLLUP))

	test("after a merge", () => {
		db.exec("SYSTEM START MERGES session_replays")
		db.exec("OPTIMIZE TABLE session_replays FINAL")
		checks(RAW)
		checks(ROLLUP)
	})
})
