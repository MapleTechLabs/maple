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
import {
	canonicalDbSystem,
	canonicalDbSystemSql,
	DB_SYSTEM_ALIASES,
} from "@maple/domain/tinybird/db-query-shape-sql"
import { serviceMapRollupInserts } from "@maple/local-server/service-map-rollup"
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
	readonly service?: string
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

/**
 * Calls a Server span in `inventory` answers, each naming the host through a different attribute.
 * They are service edges; the address lookup must hide every one from the external list.
 */
const INTERNAL_SPANS: ReadonlyArray<SeedSpan> = [
	{ id: "internal-server-address", attributes: { "server.address": "inventory-a.prod.svc.cluster.local" } },
	{
		id: "internal-peer-name",
		attributes: {
			"net.peer.name": "inventory-b.prod.svc.cluster.local",
			"http.url": "http://inventory-b.prod.svc.cluster.local:8080/items",
		},
	},
	{ id: "internal-http-host", attributes: { "http.host": "inventory-c.prod.svc.cluster.local:8080" } },
	{
		id: "internal-url-full",
		attributes: { "url.full": "http://inventory-d.prod.svc.cluster.local:8080/items" },
	},
	{
		id: "internal-http-url",
		attributes: { "http.url": "http://inventory-e.prod.svc.cluster.local/items" },
	},
	{
		id: "internal-url-authority",
		attributes: { "url.authority": "inventory-f.prod.svc.cluster.local:8080" },
	},
]

const RPC_SERVICE = "rpc-forms"
/** JSON-RPC methods are not `Service/Method`, and renamed rpc systems are one system. */
const RPC_SPANS: ReadonlyArray<SeedSpan> = Arr.map(
	[
		{ id: "jsonrpc-legacy", attributes: { "rpc.system": "jsonrpc", "rpc.method": "tools/call" } },
		{
			id: "jsonrpc-current",
			attributes: { "rpc.system.name": "jsonrpc", "rpc.method": "textDocument/didOpen" },
		},
		{
			id: "jsonrpc-service",
			attributes: { "rpc.system": "jsonrpc", "rpc.service": "mcp", "rpc.method": "tools/call" },
		},
		{ id: "dubbo-legacy", attributes: { "rpc.system": "apache_dubbo", "rpc.service": "shop.Stock" } },
		{
			id: "dubbo-current",
			attributes: { "rpc.system.name": "dubbo", "rpc.method": "shop.Stock/Reserve" },
		},
		{ id: "connect-legacy", attributes: { "rpc.system": "connect_rpc" } },
		{ id: "connect-current", attributes: { "rpc.system.name": "connectrpc" } },
	],
	(span) => ({ ...span, service: RPC_SERVICE }),
)

const HOST_SERVICE = "host-forms"
/** One host is one target, however the span spells it. */
const HOST_SPANS: ReadonlyArray<SeedSpan> = Arr.map(
	[
		{
			id: "url-userinfo",
			attributes: { "url.full": "https://user:secret@secure.example.com:8443/x?y=1" },
		},
		{ id: "url-ipv6", attributes: { "url.full": "http://[2001:db8::1]:8080/x" } },
		{ id: "address-ipv6", attributes: { "server.address": "2001:db8::1" } },
		{ id: "host-port", attributes: { "http.host": "api.example.com:8443" } },
		{ id: "authority-port", attributes: { "url.authority": "api.example.com:443" } },
		{ id: "address-plain", attributes: { "server.address": "api.example.com" } },
		{ id: "host-ipv6-port", attributes: { "http.host": "[2001:db8::2]:8080" } },
		{ id: "host-ipv6-bare", attributes: { "http.host": "2001:db8::3" } },
		{
			id: "url-no-scheme",
			attributes: { "url.full": "noscheme.example.com/x", "peer.service": "fallback-peer" },
		},
		{
			id: "url-garbage",
			attributes: { "url.full": "not a url", "http.url": "://", "peer.service": "  " },
		},
		{ id: "host-port-only", attributes: { "http.host": ":8080" } },
		{ id: "peer-blank", attributes: { "peer.service": "   " } },
		{ id: "peer-padded", attributes: { "peer.service": " padded-peer " } },
	],
	(span) => ({ ...span, service: HOST_SERVICE }),
)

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
	`('local', '${iso(atMs)}', 't-${tier}-${span.id}', 's-${tier}-${span.id}', '', 'call', '${span.kind ?? "Client"}', '${span.service ?? SERVICE}', 5000000, 'Ok', ${mapLiteral(span.attributes)})`

/** The Server span in `inventory` that answers a client span: what makes the call a service edge. */
const calleeRow = (span: SeedSpan, atMs: number, tier: string) =>
	`('local', '${iso(atMs)}', 't-${tier}-${span.id}', 'c-${tier}-${span.id}', 's-${tier}-${span.id}', 'GET /items', 'Server', 'inventory', 1000000, 'Ok', map('http.route', '/items'))`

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
		const spans = [...EXTERNAL_SPANS, ...DB_SPANS, ...INTERNAL_SPANS, ...RPC_SPANS, ...HOST_SPANS]
		const rows = [
			...Arr.map(spans, (span) => spanRow(span, sealedAt, "sealed")),
			...Arr.map(spans, (span) => spanRow(span, liveAt, "live")),
			...Arr.map(INTERNAL_SPANS, (span) => calleeRow(span, sealedAt, "sealed")),
			...Arr.map(INTERNAL_SPANS, (span) => calleeRow(span, liveAt, "live")),
			// A window that ends 15 minutes into an hour: `web` calls `inventory` and `billing`.
			spanRow(
				{ id: "trailing-inventory", service: "web", attributes: { "peer.service": "inventory" } },
				hoursBack(2, 6),
				"trailing",
			),
			spanRow(
				{ id: "trailing-billing", service: "web", attributes: { "peer.service": "billing" } },
				hoursBack(2, 6),
				"trailing",
			),
			// A traced callee: the rollup holds `checkout -> inventory` for this hour (below).
			spanRow({ id: "peer-internal", attributes: { "peer.service": "inventory" } }, sealedAt, "sealed"),
		]
		db.exec(`INSERT INTO traces (${INSERT_COLUMNS}) VALUES ${Arr.join(rows, ", ")}`)
		db.exec(
			`INSERT INTO service_map_edges_hourly (OrgId, Hour, SourceService, TargetService, CallCount) VALUES ('local', '${seconds(hoursBack(3))}', '${SERVICE}', 'inventory', 1)`,
		)
		// The traced `web -> inventory` edge sits in the bucket the window ends in; `web -> billing`
		// was only traced an hour later, outside the window.
		db.exec(
			`INSERT INTO service_map_edges_hourly (OrgId, Hour, SourceService, TargetService, CallCount) VALUES ('local', '${seconds(hoursBack(2))}', 'web', 'inventory', 1), ('local', '${seconds(hoursBack(1))}', 'web', 'billing', 1)`,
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

	// The address lookup is filled by the rollup, one completed hour at a time, as the server does.
	beforeAll(async () => {
		for (const hourMs of [hoursBack(3), hoursBack(1)]) {
			const [resolutions] = await Effect.runPromise(serviceMapRollupInserts(hourMs))
			db.exec(resolutions)
		}
		// An rpc target a view sealed before it folded renamed systems: five calls as `apache_dubbo`.
		db.exec(
			`INSERT INTO service_external_edges_hourly (OrgId, Hour, ServiceName, TargetType, TargetSystem, TargetName, CallCount, DurationSumMs, MaxDurationMs, SampleRateSum, DurationQuantiles) SELECT 'local', toDateTime('${seconds(hoursBack(4))}'), '${RPC_SERVICE}', 'rpc', 'apache_dubbo', 'shop.Stock', 5, 25, 5, 5, quantilesTDigestWeightedState(0.5, 0.95)(toUInt64(5000000), toUInt32(1))`,
		)
	})

	afterAll(() => {
		db?.close()
		if (root) rmSync(root, { recursive: true, force: true })
	})

	const externalEdges = async (window: { startTime: string; endTime: string }, serviceName = SERVICE) => {
		const compiled = await Effect.runPromise(CH.serviceExternalEdgesSQL({ serviceName }, params(window)))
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

	test("a call a traced service answers is not external, whichever attribute holds its host", async () => {
		// The view did write a row per host: the read drops them, so this is not vacuous.
		const stored = decodeNames(
			db.query(
				"SELECT TargetName AS name FROM service_external_edges_hourly WHERE OrgId = 'local' AND ServiceName = 'checkout' AND TargetName LIKE 'inventory-%' GROUP BY name ORDER BY name FORMAT JSONEachRow",
			),
		)
		expect(Arr.map(stored, (row) => row.name)).toEqual(
			Arr.map(["a", "b", "c", "d", "e", "f"], (id) => `inventory-${id}.prod.svc.cluster.local`),
		)
		const internal = (edges: ReadonlyArray<string>) => Arr.filter(edges, Str.includes("inventory"))
		expect(internal(await externalEdges(sealedWindow))).toEqual([])
		expect(internal(await externalEdges(liveWindow))).toEqual([])
	})

	test("a traced callee in the hour the window ends in hides its peer.service target", async () => {
		const window = { startTime: seconds(hoursBack(2, 1)), endTime: seconds(hoursBack(2, 15)) }
		// `billing` stays: its traced edge is in the next hour, outside the window.
		expect(await externalEdges(window, "web")).toEqual(["http - billing x1"])
	})

	test("rpc targets: JSON-RPC is named by its system, renamed systems are one", async () => {
		const live = [
			"rpc connectrpc connectrpc x2",
			"rpc dubbo shop.Stock x2",
			"rpc jsonrpc jsonrpc x2",
			"rpc jsonrpc mcp x1",
		]
		expect(await externalEdges(liveWindow, RPC_SERVICE)).toEqual(live)
		// Sealed hours add the five calls stored under the old system name.
		expect(await externalEdges(sealedWindow, RPC_SERVICE)).toEqual(
			Arr.map(live, Str.replace("shop.Stock x2", "shop.Stock x7")),
		)
	})

	test("http targets: userinfo, ports and IPv6 brackets do not split one host", async () => {
		const hosts = [
			"http - 2001:db8::1 x2",
			"http - 2001:db8::2 x1",
			"http - 2001:db8::3 x1",
			"http - api.example.com x3",
			"http - fallback-peer x1",
			"http - padded-peer x1",
			"http - secure.example.com x1",
		]
		expect(await externalEdges(sealedWindow, HOST_SERVICE)).toEqual(hosts)
		expect(await externalEdges(liveWindow, HOST_SERVICE)).toEqual(hosts)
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

	// A caller's filter is folded in TypeScript, a stored row in SQL: they must agree on every value.
	test("canonicalDbSystem folds a value exactly as canonicalDbSystemSql does", () => {
		const values = [...Rec.keys(DB_SYSTEM_ALIASES), "PostgreSQL", "MsSql", "clickhouse", "Redis", ""]
		const fromSql = decodeNames(
			db.query(
				`SELECT ${canonicalDbSystemSql("value")} AS name FROM (SELECT arrayJoin([${Arr.join(
					Arr.map(values, (value) => `'${value}'`),
					", ",
				)}]) AS value) FORMAT JSONEachRow`,
			),
		)
		expect(Arr.map(fromSql, (row) => row.name)).toEqual(Arr.map(values, canonicalDbSystem))
		expect(canonicalDbSystem("MsSql")).toBe("microsoft.sql_server")
		expect(canonicalDbSystem("clickhouse")).toBe("clickhouse")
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
