import { afterAll, beforeAll, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as CH from "@maple/query-engine/ch"
import {
	DateTime,
	Effect,
	Number as Num,
	Order,
	Record as Rec,
	Schema,
	Array as Arr,
	String as Str,
} from "effect"
import schemaSql from "@maple/local-server/schema/local-schema.sql" with { type: "text" }
import { Chdb } from "@maple/local-server/chdb"
import { LOCAL_ORG_ID } from "../src/core/executor"
import { decodeJsonEachRow } from "@maple/local-server/chdb-rows"
import { describeWithChdb } from "./libchdb-test-support"

// Dependency edges on a real ClickHouse engine. Every span is seeded twice: once in a sealed
// hour (read from the rollup the materialized view filled) and once in a partial hour (read from
// raw `traces`), so both the view body and its read-side twin are held to the same targets.

const HOUR_MS = 3_600_000
const MINUTE_MS = 60_000
const SERVICE = "checkout"

const iso = (ms: number) =>
	Str.replace("Z", "")(Str.replace("T", " ")(DateTime.formatIso(DateTime.makeUnsafe(ms))))
const seconds = (ms: number) => Str.slice(0, 19)(iso(ms))
const mapLiteral = (attributes: Readonly<Record<string, string>>) =>
	`map(${Arr.join(
		Arr.flatMap(Rec.toEntries(attributes), ([key, value]) => [`'${key}'`, `'${value}'`]),
		", ",
	)})`

interface SeedSpan {
	readonly id: string
	readonly kind?: "Client" | "Producer"
	readonly attributes: Readonly<Record<string, string>>
}

/** Client spans with no database system: the external edges. */
const EXTERNAL_SPANS: ReadonlyArray<SeedSpan> = [
	// S1: `peer.service` alone names the target; a host, when present, still wins.
	{ id: "peer-only", attributes: { "peer.service": "payments-gateway" } },
	{ id: "peer-and-host", attributes: { "peer.service": "stripe", "server.address": "api.stripe.com" } },
	{
		id: "peer-and-messaging",
		kind: "Producer",
		attributes: { "peer.service": "orders-bus", "messaging.system": "kafka" },
	},
	// S2: the current `rpc.system.name` types the span rpc; the service comes from `rpc.method`.
	{
		id: "rpc-current",
		attributes: {
			"rpc.system.name": "grpc",
			"rpc.method": "shop.Cart/AddItem",
			"server.address": "cart.internal",
		},
	},
	{ id: "rpc-current-bare", attributes: { "rpc.system.name": "grpc", "rpc.method": "AddItem" } },
	{ id: "rpc-legacy", attributes: { "rpc.system": "grpc", "rpc.service": "shop.Cart" } },
	// S5: the host chain, `server.address` > `net.peer.name` > `http.host` > URL host.
	{ id: "net-peer-name", attributes: { "net.peer.name": "legacy.partner.com" } },
	{ id: "url-full", attributes: { "url.full": "https://api.github.com/repos/maple?per_page=1" } },
	{ id: "http-url", attributes: { "http.url": "http://hooks.slack.com:443/services/T1" } },
	{
		id: "host-order-1",
		attributes: {
			"server.address": "a.example.com",
			"net.peer.name": "b.example.com",
			"http.host": "c.example.com",
			"url.full": "https://d.example.com/x",
		},
	},
	{
		id: "host-order-2",
		attributes: {
			"net.peer.name": "b.example.com",
			"http.host": "c.example.com",
			"url.full": "https://d.example.com/x",
		},
	},
]

/** Client spans with a database system: one node per database, whatever the spelling (S4). */
const DB_SPANS: ReadonlyArray<SeedSpan> = [
	{
		id: "pg-alias",
		attributes: {
			"db.system": "postgres",
			"db.namespace": "orders",
			"server.address": "db.internal",
			"peer.service": "orders-db",
		},
	},
	{ id: "pg-current", attributes: { "db.system.name": "postgresql", "db.namespace": "orders" } },
	{ id: "pg-cased", attributes: { "db.system": "PostgreSQL", "db.namespace": "orders" } },
	{ id: "mssql-legacy", attributes: { "db.system": "mssql", "db.namespace": "crm" } },
	{
		id: "mssql-current",
		attributes: { "db.system.name": "microsoft.sql_server", "db.namespace": "crm" },
	},
]

const INSERT_COLUMNS =
	"OrgId, Timestamp, TraceId, SpanId, ParentSpanId, SpanName, SpanKind, ServiceName, Duration, StatusCode, SpanAttributes"

const spanRow = (span: SeedSpan, atMs: number, tier: string) =>
	`('local', '${iso(atMs)}', 't-${tier}-${span.id}', 's-${tier}-${span.id}', '', 'call', '${span.kind ?? "Client"}', '${SERVICE}', 5000000, 'Ok', ${mapLiteral(span.attributes)})`

const edgeRow = Schema.Struct({
	targetType: Schema.String,
	targetSystem: Schema.String,
	targetName: Schema.String,
	callCount: CH.CHNumber,
})
const decodeExternal = decodeJsonEachRow(edgeRow)
const decodeDb = decodeJsonEachRow(
	Schema.Struct({ dbSystem: Schema.String, dbNamespace: Schema.String, callCount: CH.CHNumber }),
)
const decodeSummary = decodeJsonEachRow(Schema.Struct({ queryCount: CH.CHNumber }))
const decodeNames = decodeJsonEachRow(Schema.Struct({ name: Schema.String }))

const asJsonEachRow = (sql: string) => Str.replace(/\s+FORMAT\s+\w+\s*$/, "\nFORMAT JSONEachRow")(sql)
const sortedStrings = Arr.sort(Order.String)

describeWithChdb("dependency edges", () => {
	let root = ""
	let db: Chdb
	const currentHourMs = Num.multiply(
		Math.floor(Num.divideUnsafe(DateTime.nowUnsafe().epochMilliseconds, HOUR_MS)),
		HOUR_MS,
	)
	const hoursBack = (hours: number, minutes = 0) =>
		Num.sum(Num.subtract(currentHourMs, Num.multiply(hours, HOUR_MS)), Num.multiply(minutes, MINUTE_MS))
	const sealedAt = hoursBack(3, 10)
	const liveAt = hoursBack(1, 10)
	// Whole hours only: every row comes from a rollup.
	const sealedWindow = { startTime: seconds(hoursBack(5)), endTime: seconds(hoursBack(1)) }
	// Inside one hour: every row comes from raw `traces`.
	const liveWindow = { startTime: seconds(hoursBack(1, 5)), endTime: seconds(hoursBack(1, 30)) }
	const params = (window: { startTime: string; endTime: string }) => ({ orgId: LOCAL_ORG_ID, ...window })

	beforeAll(() => {
		root = mkdtempSync(join(tmpdir(), "maple-dependency-edges-"))
		db = Chdb.open({ dataDir: join(root, "data"), schemaSql })
		const spans = [...EXTERNAL_SPANS, ...DB_SPANS]
		const rows = [
			...Arr.map(spans, (span) => spanRow(span, sealedAt, "sealed")),
			...Arr.map(spans, (span) => spanRow(span, liveAt, "live")),
			// A traced callee: the rollup holds `checkout -> inventory` for this hour (below).
			spanRow({ id: "peer-internal", attributes: { "peer.service": "inventory" } }, sealedAt, "sealed"),
		]
		db.exec(`INSERT INTO traces (${INSERT_COLUMNS}) VALUES ${Arr.join(rows, ", ")}`)
		db.exec(
			`INSERT INTO service_map_edges_hourly (OrgId, Hour, SourceService, TargetService, CallCount) VALUES ('local', '${seconds(hoursBack(3))}', '${SERVICE}', 'inventory', 1)`,
		)
		// Rows a view wrote before it aliased `db.system`: five calls stored as `postgres`.
		const digest = "quantilesTDigestWeightedState(0.5, 0.95)(toUInt64(5000000), toUInt32(1))"
		db.exec(
			`INSERT INTO service_map_db_edges_hourly (OrgId, Hour, ServiceName, DbSystem, DbNamespace, CallCount, DurationSumMs, MaxDurationMs, SampleRateSum, DurationQuantiles) SELECT 'local', toDateTime('${seconds(hoursBack(4))}'), '${SERVICE}', 'postgres', 'orders', 5, 25, 5, 5, ${digest}`,
		)
		db.exec(
			`INSERT INTO service_map_db_query_shapes_hourly (OrgId, Hour, ServiceName, DbSystem, DbNamespace, QueryKey, QueryLabel, CallCount, EstimatedCount, DurationQuantiles) SELECT 'local', toDateTime('${seconds(hoursBack(4))}'), '${SERVICE}', 'postgres', 'orders', 'k', 'SELECT orders', 5, 5, ${digest}`,
		)
	})

	afterAll(() => {
		db?.close()
		if (root) rmSync(root, { recursive: true, force: true })
	})

	const externalEdges = async (window: { startTime: string; endTime: string }) => {
		const compiled = await Effect.runPromise(
			CH.serviceExternalEdgesSQL({ serviceName: SERVICE }, params(window)),
		)
		return sortedStrings(
			Arr.map(
				decodeExternal(db.query(asJsonEachRow(compiled.sql))),
				(row) =>
					`${row.targetType} ${row.targetSystem || "-"} ${row.targetName} x${Number(row.callCount)}`,
			),
		)
	}

	const dbEdges = async (window: { startTime: string; endTime: string }) => {
		const compiled = await Effect.runPromise(CH.serviceDbEdgesSQL({}, params(window)))
		return sortedStrings(
			Arr.map(
				decodeDb(db.query(asJsonEachRow(compiled.sql))),
				(row) => `${row.dbSystem} ${row.dbNamespace} x${Number(row.callCount)}`,
			),
		)
	}

	const EXTERNAL_EDGES = [
		"http - a.example.com x1",
		"http - api.github.com x1",
		"http - api.stripe.com x1",
		"http - b.example.com x1",
		"http - hooks.slack.com x1",
		"http - legacy.partner.com x1",
		"http - payments-gateway x1",
		"messaging kafka kafka x1",
		"rpc grpc grpc x1",
		"rpc grpc shop.Cart x2",
	]

	test("external targets: peer.service, rpc.system.name and the host chain, from the rollup", async () => {
		expect(await externalEdges(sealedWindow)).toEqual(EXTERNAL_EDGES)
	})

	test("external targets: the same spans read from raw traces name the same targets", async () => {
		expect(await externalEdges(liveWindow)).toEqual(EXTERNAL_EDGES)
	})

	test("a peer.service that names a traced callee stays under Services only", async () => {
		// The view did write the row: the read drops it, so this is not vacuous.
		const stored = decodeNames(
			db.query(
				"SELECT TargetName AS name FROM service_external_edges_hourly WHERE OrgId = 'local' AND TargetName = 'inventory' GROUP BY name FORMAT JSONEachRow",
			),
		)
		expect(Arr.map(stored, (row) => row.name)).toEqual(["inventory"])
		const edges = await externalEdges(sealedWindow)
		expect(Arr.filter(edges, Str.includes("inventory"))).toEqual([])
	})

	test("database edges: one node per database across db.system spellings, old rows included", async () => {
		expect(await dbEdges(sealedWindow)).toEqual(["microsoft.sql_server crm x2", "postgresql orders x8"])
	})

	test("database edges: the same spans read from raw traces land on the same node", async () => {
		expect(await dbEdges(liveWindow)).toEqual(["microsoft.sql_server crm x2", "postgresql orders x3"])
	})

	test("every database rollup stores the canonical system for new rows", () => {
		const systems = (table: string) =>
			sortedStrings(
				Arr.map(
					decodeNames(
						db.query(
							`SELECT toString(DbSystem) AS name FROM ${table} WHERE OrgId = 'local' AND QueryKeyOrEmpty != 'k' GROUP BY name FORMAT JSONEachRow`,
						),
					),
					(row) => row.name,
				),
			)
		const canonical = ["microsoft.sql_server", "postgresql"]
		expect(
			systems("(SELECT OrgId, DbSystem, '' AS QueryKeyOrEmpty FROM service_map_db_edges_minutely)"),
		).toEqual(canonical)
		expect(
			systems(
				"(SELECT OrgId, DbSystem, QueryKey AS QueryKeyOrEmpty FROM service_map_db_query_shapes_hourly)",
			),
		).toEqual(canonical)
	})

	test("the database panel counts every spelling, whichever one the caller passes", async () => {
		const queryCount = async (dbSystem: string) => {
			const compiled = await Effect.runPromise(
				CH.serviceDbQuerySummarySQL({ ...params(sealedWindow), dbSystem, dbNamespace: "orders" }),
			)
			return Number(decodeSummary(db.query(asJsonEachRow(compiled.sql)))[0]?.queryCount)
		}
		expect(await queryCount("postgresql")).toBe(8)
		expect(await queryCount("postgres")).toBe(8)
	})
})
