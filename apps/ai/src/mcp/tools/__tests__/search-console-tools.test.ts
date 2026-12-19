import { afterAll, beforeAll, beforeEach, describe, expect, it } from "@effect/vitest"
import { DateTime, Schema, String as Str } from "effect"
import {
	DescribeWarehouseTablesOutput,
	RunSqlOutput,
	SearchConsolePagesOutput,
	SearchConsoleQueriesOutput,
} from "@maple/domain/mcp-outputs"
import { executeSql } from "@maple/backend/testing/test-pglite"

import type { McpToolResult } from "../types"
import { installFakeWarehouse, restoreWarehouse, type FixtureRule } from "../../__evals__/fake-warehouse"
import { makeEvalRuntime, markdown, runToolDirect, type EvalRuntime } from "../../__evals__/eval-runtime"
import { FIXTURES } from "../../__evals__/utils"
import { queryTrendSql } from "../search-console-queries"

const SITE = "sc-domain:acme.dev"
const OTHER_SITE = "https://blog.acme.dev/"
const sqlSeen: string[] = []

const readsSearch = (sql: string, grain: string) =>
	Str.includes("search_console_daily")(sql) && Str.includes(`'${grain}'`)(sql)

const fixtures: FixtureRule[] = [
	{
		match: (sql) => (Str.includes("previousClicks")(sql) ? (sqlSeen.push(sql), true) : false),
		rows: [
			{
				clicks: 1200,
				impressions: 60000,
				ctr: 0.02,
				position: 8.4,
				previousClicks: 1000,
				previousImpressions: 50000,
				previousCtr: 0.02,
				previousPosition: 9.1,
			},
		],
	},
	{
		match: (sql) => (readsSearch(sql, "query") ? (sqlSeen.push(sql), true) : false),
		rows: [
			{ query: "acme pricing", clicks: 300, impressions: 4000, ctr: 0.075, position: 2.1 },
			{ query: "acme o'reilly review", clicks: 120, impressions: 9000, ctr: 0.013, position: 6.5 },
		],
	},
	{
		match: (sql) => (readsSearch(sql, "page") ? (sqlSeen.push(sql), true) : false),
		rows: [
			{
				page: "https://acme.dev/pricing",
				clicks: 500,
				impressions: 8000,
				positionSum: 24000,
				ctr: 0.0625,
				position: 3,
			},
			{
				page: "https://acme.dev/docs/",
				clicks: 80,
				impressions: 20000,
				positionSum: 160000,
				ctr: 0.004,
				position: 8,
			},
		],
	},
	// run_sql on the site grain: nothing imported, as an org on its own ClickHouse would see.
	{
		match: (sql) => (readsSearch(sql, "site") ? (sqlSeen.push(sql), true) : false),
		rows: [],
	},
	{
		match: (sql) => (Str.includes("EntryPath")(sql) ? (sqlSeen.push(sql), true) : false),
		rows: (sql) =>
			Str.includes("signup")(sql)
				? [
						{
							host: "acme.dev",
							entryPath: "/pricing",
							sessions: 40,
							bouncedSessions: 0,
							identifiedSessions: 40,
						},
					]
				: [
						{
							host: "acme.dev",
							entryPath: "/pricing",
							sessions: 400,
							bouncedSessions: 100,
							identifiedSessions: 400,
						},
						{
							host: "acme.dev",
							entryPath: "/docs",
							sessions: 60,
							bouncedSessions: 54,
							identifiedSessions: 60,
						},
					],
	},
]

let rt: EvalRuntime

const sql = (text: string, params: ReadonlyArray<unknown> = []) => executeSql(rt.testDb, text, [...params])

const connectGoogle = (revoked = false) =>
	sql(
		`INSERT INTO oauth_connections (id, org_id, provider, external_user_id, external_account_name,
			connected_by_user_id, access_token_ciphertext, access_token_iv, access_token_tag, created_at, updated_at, revoked_at)
		 VALUES ('oauth_google', $1, 'google', 'google-user', 'Acme', 'user_eval', 'c', 'i', 't', now(), now(), $2)`,
		[FIXTURES.orgId, revoked ? DateTime.formatIso(DateTime.nowUnsafe()) : null],
	)

/** History imported back to 2025-01-01 unless `backfill` says otherwise. */
const addSite = (
	id: string,
	siteUrl: string,
	watermark: string | null,
	lastError: string | null = null,
	backfill: string | null = watermark === null ? null : "2025-01-01",
) =>
	sql(
		`INSERT INTO search_console_sites (id, org_id, oauth_connection_id, site_url, permission_level, enabled,
			watermark_date, backfill_date, last_synced_at, last_error, created_at, updated_at)
		 VALUES ($1, $2, 'oauth_google', $3, 'siteOwner', true, $4, $5, now(), $6, now(), now())`,
		[id, FIXTURES.orgId, siteUrl, watermark, backfill, lastError],
	)

const call = (name: string, params: Record<string, unknown>): Promise<McpToolResult> =>
	runToolDirect(rt, name, params)

beforeAll(() => {
	installFakeWarehouse(fixtures)
	rt = makeEvalRuntime()
})

afterAll(async () => {
	restoreWarehouse()
	await rt.dispose()
})

beforeEach(async () => {
	await sql("DELETE FROM search_console_sites")
	await sql("DELETE FROM oauth_connections")
	sqlSeen.length = 0
})

describe("search console tools before data exists", () => {
	it("is unavailable when Google is not connected or the grant was revoked", async () => {
		const missing = await call("search_console_queries", {})
		expect(missing.isError).toBe(true)
		expect(missing.failureCategory).toBe("unavailable")
		// The eval deployment has no Google OAuth client, the stronger form of not connected.
		expect(markdown(missing)).toContain("cannot be connected")

		await connectGoogle(true)
		const revoked = await call("search_console_pages", {})
		expect(revoked.failureCategory).toBe("unavailable")
		expect(markdown(revoked)).toContain("revoked")
		expect(sqlSeen).toEqual([])
	})
})

describe("search_console_queries", () => {
	beforeEach(async () => {
		await connectGoogle()
		await addSite("2b1e0c3b-0000-4000-8000-000000000001", SITE, "2026-10-28")
		await addSite("2b1e0c3b-0000-4000-8000-000000000002", OTHER_SITE, "2026-10-28")
	})

	it("ends the default window on the last complete day and reports totals with deltas", async () => {
		const result = await call("search_console_queries", {
			site: "acme.dev",
			device: "mobile",
			country: "USA",
		})
		expect(result.isError).toBeUndefined()
		const output = Schema.decodeUnknownSync(SearchConsoleQueriesOutput)(result.structuredContent)
		expect(output.site.siteUrl).toBe(SITE)
		expect(output.site.otherSites).toEqual([OTHER_SITE])
		expect(output.timeRange.end).toBe("2026-10-28 23:59:59")
		expect(output.totals).toMatchObject({ clicks: 1200, previous: { clicks: 1000 } })
		expect(output.queries.map((q) => q.query)).toEqual(["acme pricing", "acme o'reilly review"])
		expect(output.country).toBe("usa")
		const querySql = sqlSeen.find((s) => readsSearch(s, "query")) ?? ""
		expect(querySql).toContain("'usa'")
		expect(querySql).toContain("'mobile'")
		expect(querySql).toContain("OrgId")

		const text = markdown(result)
		expect(text).toContain("+20.0%")
		expect(text).toContain("Totals are the whole property's")
		expect(text).toContain("`search_console_pages")
		expect(text).toContain("`run_sql")
	})

	it("omits deltas while the previous period's history is still importing", async () => {
		// The default 28-day window starts Oct 1; its previous period starts Sep 3, before Sep 20.
		await sql("UPDATE search_console_sites SET backfill_date = '2026-09-20'")
		const result = await call("search_console_queries", { site: SITE })
		const output = Schema.decodeUnknownSync(SearchConsoleQueriesOutput)(result.structuredContent)
		expect(output.comparable).toBe(false)
		expect(output.site.historyFrom).toBe("2026-09-20")
		const text = markdown(result)
		expect(text).not.toContain("+20.0%")
		expect(text).toContain("History before 2026-09-20 is still importing")
		expect(text).not.toContain("Deltas compare against the previous period")
	})
})

describe("search_console_pages", () => {
	beforeEach(async () => {
		await connectGoogle()
		await addSite("2b1e0c3b-0000-4000-8000-000000000001", SITE, "2026-10-28")
	})

	it("flags a window that starts before the imported history as partial", async () => {
		await sql("UPDATE search_console_sites SET backfill_date = '2026-10-20'")
		const result = await call("search_console_pages", {})
		const output = Schema.decodeUnknownSync(SearchConsolePagesOutput)(result.structuredContent)
		expect(output.complete).toBe(false)
		expect(markdown(result)).toContain("History before 2026-10-20 is still importing")
	})
})

describe("search_console_daily in raw SQL", () => {
	it("is described with its grain, version and position rules", async () => {
		const result = await call("describe_warehouse_tables", { tables: ["search_console_daily"] })
		const output = Schema.decodeUnknownSync(DescribeWarehouseTablesOutput)(result.structuredContent)
		const notes = output.described?.[0]?.notes?.join("\n") ?? ""
		expect(notes).toContain("never sum across grains")
		expect(notes).toContain("SearchType = 'web:complete', IngestedAt")
		expect(notes).toContain("sum(PositionSum) / sum(Impressions)")
	})

	it("runs the trend SQL the queries tool suggests, scoped to the org", async () => {
		const result = await call("run_sql", {
			sql: queryTrendSql(SITE, "acme o'reilly review"),
			start_time: "2026-10-01 00:00:00",
			end_time: "2026-10-28 23:59:59",
		})
		expect(result.isError).toBeUndefined()
		expect(
			Schema.decodeUnknownSync(RunSqlOutput)(result.structuredContent).managedOnlyTables,
		).toBeUndefined()
		expect(sqlSeen.at(-1)).toContain(`OrgId = '${FIXTURES.orgId}'`)
	})
})
