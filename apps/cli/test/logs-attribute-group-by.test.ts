// A logs widget grouped by `attr.<key>` or `resource.<key>` runs end to end on the real ClickHouse
// engine (chDB): the query builder lowers the draft, the request is decoded as the API decodes it,
// and the engine answers with the grouped counts.

import { afterAll, beforeAll, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { baselineWarehouseCapabilities } from "@maple/query-engine"
import { compiledQueryOf, normalizeSqlForClickHouseClient } from "@maple/query-engine/execution"
import { buildBreakdownQuerySpec, buildTimeseriesQuerySpec } from "@maple/query-engine/query-builder"
import { makeQueryEngineExecute, type QueryEngineWarehouse } from "@maple/query-engine/runtime"
import schemaSql from "@maple/local-server/schema/local-schema.sql" with { type: "text" }
import { Chdb } from "@maple/local-server/chdb"
import { OrgId } from "@maple/domain"
import { QueryEngineExecuteRequest } from "@maple/domain/query-engine"
import { DateTime, Array as Arr, Effect, Record as Rec, Schema, String as Str } from "effect"
import { describeWithChdb } from "./libchdb-test-support"

const ORG = "org_logs_group"
const tenant = { orgId: Schema.decodeSync(OrgId)(ORG) }

// Now-relative so the table's TTL keeps the rows; one whole hour, two hours back.
const HOUR_MS = 3_600_000
const START_MS = Math.floor(DateTime.nowUnsafe().epochMilliseconds / HOUR_MS) * HOUR_MS - 2 * HOUR_MS
const chDateTime = (ms: number): string =>
	Str.slice(0, 19)(Str.replace("T", " ")(DateTime.formatIso(DateTime.makeUnsafe(ms))))

interface LogSeed {
	readonly org?: string
	readonly service: string
	readonly severity: string
	readonly attributes?: Record<string, string>
	readonly resource?: Record<string, string>
}

const seeds: ReadonlyArray<LogSeed> = [
	{
		service: "api",
		severity: "ERROR",
		attributes: { tenantId: "acme" },
		resource: { "k8s.pod.name": "api-0" },
	},
	{
		service: "api",
		severity: "ERROR",
		attributes: { tenantId: "acme" },
		resource: { "k8s.pod.name": "api-1" },
	},
	{
		service: "api",
		severity: "INFO",
		attributes: { tenantId: "acme" },
		resource: { "k8s.pod.name": "api-0" },
	},
	{
		service: "api",
		severity: "ERROR",
		attributes: { tenantId: "globex" },
		resource: { "k8s.pod.name": "api-0" },
	},
	// No tenant: grouped apart from every named tenant.
	{ service: "worker", severity: "INFO", resource: { "k8s.pod.name": "worker-0" } },
	// A key of another case is another key.
	{ service: "worker", severity: "INFO", attributes: { tenantid: "lower" } },
	{ org: "org_other", service: "api", severity: "ERROR", attributes: { tenantId: "acme" } },
]

const mapLiteral = (entries: Record<string, string> = {}) =>
	`map(${Arr.join(
		Arr.flatMap(Rec.toEntries(entries), ([key, value]) => [`'${key}'`, `'${value}'`]),
		", ",
	)})`

const row = (seed: LogSeed, index: number) => {
	const at = chDateTime(START_MS + 60_000 * (index + 1))
	return `('${seed.org ?? ORG}', '${at}', '${at}', '${seed.service}', '${seed.severity}', 9, 'log ${index}', ${mapLiteral(seed.attributes)}, ${mapLiteral(seed.resource)})`
}

const decodeRequest = Schema.decodeUnknownSync(Schema.fromJsonString(QueryEngineExecuteRequest))
const decodeJsonLine = Schema.decodeUnknownSync(
	Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
)

type Draft = Parameters<typeof buildTimeseriesQuerySpec>[0]

const draft = (groupBy: string[], overrides: Partial<Draft> = {}): Draft => ({
	id: "q",
	name: "A",
	dataSource: "logs",
	aggregation: "count",
	whereClause: "",
	stepInterval: "1h",
	addOns: { groupBy: true, having: false, orderBy: false, limit: false, legend: false },
	groupBy,
	...overrides,
})

describeWithChdb("logs group by attribute on chDB", () => {
	let root: string
	let db: Chdb

	const runRows = (sql: string) =>
		Effect.sync(() =>
			Arr.map(
				Arr.filter(Str.split("\n")(db.query(normalizeSqlForClickHouseClient(sql))), Str.isNonEmpty),
				(line) => decodeJsonLine(line),
			),
		)

	const warehouse: QueryEngineWarehouse = {
		rawSqlQuery: (_tenant, sql) => runRows(sql),
		compiledQuery: (_tenant, compiled) =>
			runRows(compiledQueryOf(compiled).sql).pipe(
				Effect.flatMap((rows) => compiledQueryOf(compiled).decodeRows(rows).pipe(Effect.orDie)),
			),
		compiledQueryWithCapabilities: (_tenant, compile) =>
			compile(baselineWarehouseCapabilities()).pipe(
				Effect.orDie,
				Effect.flatMap((compiled) =>
					runRows(compiledQueryOf(compiled).sql).pipe(
						Effect.flatMap((rows) =>
							compiledQueryOf(compiled).decodeRows(rows).pipe(Effect.orDie),
						),
					),
				),
			),
	}
	const execute = makeQueryEngineExecute(warehouse)

	// The built spec goes over the wire as JSON, as a dashboard widget sends it.
	const run = (built: ReturnType<typeof buildTimeseriesQuerySpec>, endMs = START_MS + HOUR_MS - 1000) => {
		expect(built.error).toBeNull()
		expect(built.warnings).toEqual([])
		const request = decodeRequest(
			JSON.stringify({
				startTime: chDateTime(START_MS),
				endTime: chDateTime(endMs),
				query: built.query,
			}),
		)
		return Effect.runPromise(execute(tenant, request))
	}

	const timeseries = async (groupBy: string[], overrides: Partial<Draft> = {}, endMs?: number) => {
		const response = await run(buildTimeseriesQuerySpec(draft(groupBy, overrides)), endMs)
		expect(response.result.kind).toBe("timeseries")
		return response.result.kind === "timeseries"
			? Arr.map(response.result.data, (point) => point.series)
			: []
	}

	const breakdown = async (groupBy: string[]) => {
		const response = await run(buildBreakdownQuerySpec(draft(groupBy)))
		expect(response.result.kind).toBe("breakdown")
		return response.result.kind === "breakdown"
			? Rec.fromEntries(Arr.map(response.result.data, (entry) => [entry.name, entry.value] as const))
			: {}
	}

	beforeAll(() => {
		root = mkdtempSync(join(tmpdir(), "maple-logs-group-by-"))
		db = Chdb.open({ dataDir: join(root, "data"), schemaSql })
		db.exec(
			`INSERT INTO logs (OrgId, Timestamp, TimestampTime, ServiceName, SeverityText, SeverityNumber, Body, LogAttributes, ResourceAttributes) VALUES ${Arr.join(Arr.map(seeds, row), ", ")}`,
		)
	})

	afterAll(() => {
		db?.close()
		if (root) rmSync(root, { recursive: true, force: true })
	})

	test("a timeseries counts logs per log attribute value, in this org only", async () => {
		expect(await timeseries(["attr.tenantId"])).toEqual([{ acme: 3, globex: 1, all: 2 }])

		// a timeseries counts logs per resource attribute value
		expect(await timeseries(["resource.k8s.pod.name"])).toEqual([
			{ "api-0": 3, "api-1": 1, "worker-0": 1, all: 1 },
		])

		// a built-in dimension and both kinds of key join into one series name
		expect(await timeseries(["severity", "attr.tenantId", "resource.k8s.pod.name"])).toEqual([
			{
				"ERROR · acme · api-0": 1,
				"ERROR · acme · api-1": 1,
				"INFO · acme · api-0": 1,
				"ERROR · globex · api-0": 1,
				"INFO · worker-0": 1,
				INFO: 1,
			},
		])

		// the where clause filters before the group
		expect(await timeseries(["attr.tenantId"], { whereClause: 'severity = "ERROR"' })).toEqual([
			{ acme: 2, globex: 1 },
		])

		// the series cap keeps the largest attribute groups
		expect(await timeseries(["attr.tenantId"], { seriesLimit: "1" })).toEqual([{ acme: 3 }])

		// a breakdown counts logs per log attribute and per resource attribute
		expect(await breakdown(["attr.tenantId"])).toEqual({ acme: 3, globex: 1, "": 2 })
		expect(await breakdown(["resource.k8s.pod.name"])).toEqual({
			"api-0": 3,
			"api-1": 1,
			"worker-0": 1,
			"": 1,
		})
	})

	// Hourly buckets by service read the rollup, which cannot answer for part of an hour.
	test("an hourly volume counts the hour still running, and each log once", async () => {
		const partial = START_MS + 4 * 60_000 + 30_000
		expect(await timeseries(["service"], {}, partial)).toEqual([{ api: 4 }])

		const whole = START_MS + HOUR_MS + 60_000
		expect(await timeseries(["service"], {}, whole)).toEqual([{ api: 4, worker: 2 }, {}])
	})
})
