import { afterAll, beforeAll, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DB_QUERY_PUBLIC_LABEL_SQL } from "@maple/domain/tinybird/db-query-shape-sql"
import * as CH from "@maple/query-engine/ch"
import { Array as Arr, DateTime, Effect, Record as Rec, Schema, String as Str } from "effect"
import schemaSql from "@maple/local-server/schema/local-schema.sql" with { type: "text" }
import { Chdb } from "@maple/local-server/chdb"
import { decodeJsonEachRow } from "@maple/local-server/chdb-rows"
import { normalizeSqlForClickHouseClient } from "@maple/query-engine/execution"
import { LOCAL_ORG_ID } from "../src/core/executor"
import { describeWithChdb, recentChdbDay } from "./libchdb-test-support"

// What a Maple AI Alerts notification reads, on a real ClickHouse engine: a slow database, whose
// slow calls all belong to one query, behind a service whose requests slow down with it.

const SERVICE = "shop-ai"
const MINUTE = 60_000
const at = (ms: number) =>
	Str.slice(0, 23)(Str.replace("T", " ")(DateTime.formatIso(DateTime.makeUnsafe(ms))))
const seconds = (ms: number) => Str.slice(0, 19)(at(ms))
const map = (entries: Readonly<Record<string, string>>) =>
	`map(${Arr.join(
		Arr.flatMap(Rec.toEntries(entries), ([key, value]) => [`'${key}'`, `'${value}'`]),
		", ",
	)})`

interface Seed {
	readonly startMs: number
	readonly durationMs: number
	readonly kind: "Server" | "Client" | "Internal"
	readonly name: string
	readonly attributes: Readonly<Record<string, string>>
	readonly status?: "Error"
	readonly environment?: string
	readonly parent?: string
}

describeWithChdb("smart alert context", () => {
	const alert = DateTime.toEpochMillis(DateTime.makeUnsafe(`${recentChdbDay().day}T12:30:00Z`))
	const windowStart = alert - 29 * MINUTE
	const params = {
		orgId: LOCAL_ORG_ID,
		serviceName: SERVICE,
		startTime: seconds(windowStart),
		endTime: seconds(alert + MINUTE),
		alertFrom: seconds(alert),
		slowNs: 100_000_000,
	}
	let dataDir: string
	let db: Chdb

	const query = (table: string, summary: string, durationMs: number, startMs: number): Seed => ({
		startMs,
		durationMs,
		kind: "Client",
		name: "execute",
		attributes: { "db.system.name": "postgresql", "db.query.summary": `${summary} ${table}` },
	})
	const request = (route: string, durationMs: number, startMs: number, status = "200"): Seed => ({
		startMs,
		durationMs,
		kind: "Server",
		name: "http.server GET",
		attributes: { "http.route": route, "http.response.status_code": status },
	})
	const step = (name: string, startMs: number, failed: boolean): Seed => ({
		startMs,
		durationMs: 5,
		kind: "Internal",
		name,
		attributes: {},
		...(failed ? { status: "Error" as const } : undefined),
	})
	const minutes = Arr.makeBy(30, (index) => windowStart + index * MINUTE)
	const seeds: ReadonlyArray<Seed> = [
		...Arr.flatMap(minutes, (start) => {
			const slow = start === alert
			return [
				...Arr.makeBy(8, (i) => query("messages", "SELECT", slow ? 900 : 40, start + i * 1000)),
				...Arr.makeBy(4, (i) => query("rules", "SELECT", 20, start + i * 1000)),
				...Arr.makeBy(5, (i) => request("/chat", slow ? 1200 : 80, start + i * 1000)),
				request("/health", 1, start, slow ? "503" : "200"),
				// One operation that is shown under a name for each path.
				...Arr.makeBy(2, (i) => ({
					...step("GET", start + i * 1000, slow && i === 0),
					kind: "Client" as const,
					attributes: {
						"http.request.method": "GET",
						"url.path": i === 0 ? "/users/ada" : "/users/bob",
					},
				})),
				// The same for requests that name no route.
				...Arr.makeBy(2, (i) => ({
					...step("PUT", start + i * 1000, slow),
					parent: "",
					attributes: { "url.path": i === 0 ? "/users/ada" : "/users/bob" },
				})),
				// A step whose name is also how the requests to that route are shown.
				step("GET /health", start, slow),
				...Arr.makeBy(3, (i) => step("vault.fetchKey", start + i * 1000, slow && i < 2)),
				// Called by another traced service: a request, but not one the detector counts by route.
				{ ...request("/internal", 1, start, "503"), parent: "caller" },
			]
		}),
		// The one slowest call, of a query that is not the cause.
		query("exports", "COPY", 5_000, alert + 1000),
		// Names no table: the only one it mentions is inside a value.
		{
			...query("", "", 950, alert + 1000),
			attributes: { "db.system.name": "mysql", "db.statement": "SELECT $$from ada$$, \\'from bob\\'" },
		},
		// The value goes on past the escaped quote.
		{
			...query("", "", 150, alert + 1000),
			attributes: {
				"db.system.name": "mysql",
				"db.statement": String.raw`SELECT \'it\\\'s from ada\'`,
			},
		},
		// Ended in the alert's minute, though it started in the one before.
		query("late", "SELECT", 20_000, alert - 10_000),
		{ ...query("staging", "SELECT", 9_000, alert + 1000), environment: "staging" },
	]

	const run = <S extends Schema.Codec<unknown, unknown>>(
		compiled: Effect.Effect<{ readonly sql: string }, unknown>,
		rowSchema: S,
	) => decodeJsonEachRow(rowSchema)(db.query(normalizeSqlForClickHouseClient(Effect.runSync(compiled).sql)))
	const seriesOf = (opts: CH.SmartAlertContextOpts) =>
		run(CH.compile(CH.smartAlertSeriesQuery(opts), params), CH.smartAlertSeriesRowSchema)
	const contributorsOf = (opts: CH.SmartAlertContributorsOpts) =>
		run(CH.compile(CH.smartAlertContributorsQuery(opts), params), CH.smartAlertContributorsRowSchema)

	beforeAll(() => {
		dataDir = mkdtempSync(join(tmpdir(), "maple-smart-alert-"))
		db = Chdb.open({ dataDir, schemaSql })
		db.exec(
			`INSERT INTO traces (OrgId, Timestamp, TraceId, SpanId, ParentSpanId, SpanName, SpanKind, ServiceName, Duration, StatusCode, SpanAttributes, ResourceAttributes) VALUES ${Arr.join(
				Arr.map(
					seeds,
					(seed, index) =>
						`('${LOCAL_ORG_ID}', '${at(seed.startMs)}', 't${index}', 's${index}', '${seed.parent ?? (seed.kind === "Server" ? "" : "p")}', '${seed.name}', '${seed.kind}', '${SERVICE}', ${seed.durationMs * 1_000_000}, '${seed.status ?? "Unset"}', ${map(seed.attributes)}, ${map({ "deployment.environment": seed.environment ?? "production" })})`,
				),
				", ",
			)}`,
		)
	})
	afterAll(() => {
		db.close()
		rmSync(dataDir, { recursive: true, force: true })
	})

	test("the series holds the database signal beside the requests it slowed", () => {
		for (const environment of ["column", "attribute"] as const) {
			const series = seriesOf({ subject: "database", failures: "span", environment })
			expect(series).toHaveLength(30)
			expect(series[0]).toMatchObject({ calls: 12, p90Ms: 40, requests: 9, requestP90Ms: 80 })
			const last = series.at(-1)
			expect(last?.minute.epochMilliseconds).toBe(alert)
			// 8 + 4 + COPY + the two unnamed ones + the call that only ended here; staging is not counted.
			expect(last).toMatchObject({ calls: 16, requests: 9, requestP90Ms: 1200 })
			expect(last?.p90Ms).toBeGreaterThan(900)
		}
	})

	test("the query behind the slow calls leads, not the single slowest call", () => {
		const contributors = contributorsOf({
			subject: "database",
			failures: "span",
			environment: "column",
			rankBy: "slow",
			limit: 4,
		})
		expect(Arr.map(contributors, (row) => row.name)).toEqual([
			"SELECT messages",
			"SELECT",
			"SELECT late",
			"COPY exports",
		])
		expect(contributors[0]).toMatchObject({ calls: 8, slowCalls: 8, p90Ms: 900, usualP90Ms: 40 })
	})

	test("a statement's label never names a table read out of a value or comment", () => {
		const labelOf = (statement: string) => {
			const text = Str.replaceAll("'", "\\'")(Str.replaceAll("\\", "\\\\")(statement))
			return decodeJsonEachRow(Schema.Struct({ label: Schema.String }))(
				db.query(
					`SELECT ${DB_QUERY_PUBLIC_LABEL_SQL} AS label FROM (SELECT map('db.statement', '${text}') AS SpanAttributes, 'span' AS SpanName)`,
				),
			)[0]?.label
		}
		for (const statement of [
			"SELECT $$from ada$$",
			"SELECT $a$ $b$ from ada $a$",
			String.raw`SELECT "it\"s from ada"`,
			"SELECT 'cut off from ada",
			String.raw`SELECT 'it\'s from ada'`,
			String.raw`SELECT 'C:\' AS path, ' from ada'`,
			"SELECT /* outer /* inner */ ' */ $$foo' from ada$$",
			"SELECT q'[it's from ada]'",
			"SELECT 1--'a\n from ada'",
			"SELECT 1 # it's\n, ' from ada'",
			"SELECT `a'b`, ' from ada'",
		]) {
			expect(labelOf(statement)).toBe("SELECT")
		}
		expect(labelOf("-- name: Users\nSELECT * FROM `users` # it's ada")).toBe("SELECT users")
		expect(labelOf('SELECT * FROM "users" /* from ada */')).toBe("SELECT users")
		expect(labelOf(String.raw`UPDATE users SET path = 'C:\ada'`)).toBe("UPDATE users")
	})

	test("the hash the detector sends finds its route, and leads the list", () => {
		const hashes = decodeJsonEachRow(Schema.Struct({ hash: Schema.String }))(
			db.query("SELECT toString(cityHash64('/health')) AS hash"),
		)
		const hash = hashes[0]?.hash ?? ""
		const target = { kind: "route", hash } as const
		const opts = { subject: "requests", failures: "http", environment: "column", target } as const
		const contributors = contributorsOf({ ...opts, rankBy: "failing" })
		expect(contributors).toHaveLength(1)
		expect(contributors[0]).toMatchObject({ name: "GET /health", blamed: 1, calls: 1, failures: 1 })
		const series = seriesOf(opts)
		expect(series.at(-1)).toMatchObject({ calls: 1, failures: 1, requests: 9, requestFailures: 2 })
	})

	const failingStep = (name: string) => {
		const hash =
			decodeJsonEachRow(Schema.Struct({ hash: Schema.String }))(
				db.query(`SELECT toString(cityHash64('${name}')) AS hash`),
			)[0]?.hash ?? ""
		return {
			subject: "operations",
			failures: "span",
			environment: "column",
			target: { kind: "operation", hash },
		} as const
	}

	test("a failing step inside a request is found by its hash", () => {
		const opts = failingStep("vault.fetchKey")
		const contributors = contributorsOf({ ...opts, rankBy: "failing" })
		expect(contributors[0]).toMatchObject({ name: "vault.fetchKey", blamed: 1, calls: 3, failures: 2 })
		// A request that answered 5xx counts as failed, though its span is not marked as an error.
		expect(seriesOf(opts).at(-1)).toMatchObject({
			calls: 3,
			failures: 2,
			requests: 9,
			requestFailures: 4,
		})
	})

	test("a failing step keeps the one name the detector measured", () => {
		const contributors = contributorsOf({ ...failingStep("GET"), rankBy: "failing" })
		expect(
			JSON.stringify(contributorsOf({ ...failingStep("vault.fetchKey"), rankBy: "failing", limit: 9 })),
		).not.toContain("ada")
		expect(contributors[0]).toMatchObject({ name: "GET", blamed: 1, calls: 2, failures: 1 })
		expect(contributorsOf({ ...failingStep("PUT"), rankBy: "failing" })[0]).toMatchObject({
			name: "PUT",
			blamed: 1,
			calls: 2,
			failures: 2,
		})
		expect(contributorsOf({ ...failingStep("GET /health"), rankBy: "failing" })[0]).toMatchObject({
			name: "GET /health",
			blamed: 1,
			calls: 1,
			failures: 1,
		})
	})
})
