// SAFETY-FILE: JSON in this test is emitted by ClickHouse before its fields are asserted.
// Server spans on the real migration chain must land in `scanner_requests` only when they probe
// or come from a named scanner, runtimes must roll up per service, and the Security Center
// queries must read both.

import { afterAll, assert, beforeAll, describe, it } from "@effect/vitest"
import { PROBE_SIGNATURES, attackChainReasons, attackStagesOf } from "@maple/domain/security-telemetry"
import * as CH from "@maple/query-engine/ch"
import {
	applyRealMigrations,
	clickhouseE2eEnabled,
	clickhouseExec,
	uniqueDatabase,
} from "@maple/backend-testing/clickhouse-e2e-support"
import { DateTime, Array as Arr, Effect, Order, Record as Rec, String as Str } from "effect"
import { OrgId } from "@maple/primitives"

const database = uniqueDatabase("maple_security_telemetry_e2e")
const ORG_ID = OrgId.make("org_security_telemetry_e2e")
const OTHER_ORG_ID = OrgId.make("org_security_telemetry_other")

// Anchored to now: `traces` carries a 30-day TTL enforced at insert.
const BASE_MS = DateTime.nowUnsafe().epochMilliseconds - 2 * 3_600_000
const chDateTime = (epochMs: number): string =>
	Str.slice(0, 19)(Str.replace("T", " ")(DateTime.formatIso(DateTime.makeUnsafe(epochMs))))

interface SeedSpan {
	readonly traceId: string
	readonly kind?: string
	readonly service?: string
	readonly path: string
	readonly query?: string
	readonly status: string
	readonly client?: string
	readonly userAgent?: string
	readonly resource?: Record<string, string>
	/** Milliseconds after `BASE_MS`; defaults to one second per position in the seed. */
	readonly offsetMs?: number
}

const NODE_RESOURCE = {
	"process.runtime.name": "nodejs",
	"process.runtime.version": "18.20.8",
	"telemetry.sdk.language": "nodejs",
	"telemetry.sdk.name": "opentelemetry",
	"telemetry.sdk.version": "1.30.0",
}

const SPANS: ReadonlyArray<SeedSpan> = [
	// Probes the service refused.
	{ traceId: "p1", path: "/.env", status: "404", client: "203.0.113.7" },
	{ traceId: "p2", path: "/.git/config", status: "404", client: "203.0.113.7" },
	{ traceId: "p3", path: "/wp-login.php", status: "404", client: "198.51.100.2" },
	// The exposure: a secrets file answered 200.
	{ traceId: "p4", path: "/api/.ENV.production", status: "200", client: "203.0.113.7" },
	// WordPress answering is normal for a WordPress site: counted, never critical.
	{ traceId: "p5", path: "/wp-login.php", status: "200", client: "198.51.100.2" },
	// Anchored: a health route ending in server-status is not a probe, the root one is.
	{ traceId: "a1", path: "/api/server-status", status: "200", client: "10.0.0.5" },
	{ traceId: "a2", path: "/server-status", status: "403", client: "203.0.113.7" },
	// A WordPress path that hides a traversal is filed under the critical signature.
	{
		traceId: "w1",
		path: "/wp-content/plugins/x/../../../etc/passwd",
		status: "404",
		client: "203.0.113.7",
	},
	// Traversal in the query string.
	{
		traceId: "q1",
		path: "/index.php",
		query: "page=../../etc/passwd",
		status: "404",
		client: "203.0.113.7",
	},
	// A probe only in the query, answered by a route that ignores it: probe traffic, not an answer.
	{
		traceId: "q2",
		service: "edge",
		path: "/",
		query: "page=/etc/passwd",
		status: "200",
		resource: { "process.runtime.name": "workerd" },
	},
	// A source-control path answered 200 with a secrets token in the query: filed under the path's own.
	{ traceId: "q3", path: "/.git/HEAD", query: "file=/.env", status: "200" },
	// A named scanner on an ordinary path.
	{ traceId: "s1", path: "/", status: "200", client: "192.0.2.9", userAgent: "Mozilla/5.0 zgrab/0.x" },
	// The same address with a browser user agent: the source row keeps the scanner's own.
	{
		traceId: "s2",
		path: "/.git/HEAD",
		status: "404",
		client: "192.0.2.9",
		userAgent: "Mozilla/5.0 Chrome/120",
	},
	// A second named tool from the same address: the row shows one tool and that tool's user agent.
	{
		traceId: "s3",
		path: "/",
		status: "200",
		client: "192.0.2.9",
		userAgent: "Nuclei - Open-source project",
	},
	// Not probes: an ordinary request, and a probe path on a client span.
	{ traceId: "n1", path: "/api/users", status: "200", client: "203.0.113.7" },
	{ traceId: "n2", kind: "Client", path: "/.env", status: "404" },
	// A second service on Python, and one with no runtime version.
	{
		traceId: "n3",
		service: "billing",
		path: "/invoices",
		status: "200",
		resource: { "process.runtime.name": "cpython", "process.runtime.version": "3.12.4" },
	},
	// Bun under the stock OTel JS SDK reports nodejs and its Node.js compatibility version.
	{
		traceId: "n5",
		service: "worker",
		path: "/jobs",
		status: "200",
		resource: {
			"process.runtime.name": "nodejs",
			"process.runtime.version": "24.3.0",
			"process.executable.name": "bun",
		},
	},
	{
		traceId: "n4",
		service: "edge",
		path: "/",
		status: "200",
		resource: { "process.runtime.name": "workerd" },
	},
	// ARTEX's enrichment probe, then Nuclei from the same address: max(Scanner) picks Nuclei, the
	// agent column must still name ARTEX. norma names a client but is not an attack agent.
	{ traceId: "x1", path: "/", status: "200", client: "192.0.2.61", userAgent: "artex-enrich/1.0" },
	{
		traceId: "x3",
		path: "/",
		status: "200",
		client: "192.0.2.61",
		userAgent: "Nuclei - Open-source project",
	},
	{ traceId: "x2", path: "/pricing", status: "200", client: "192.0.2.62", userAgent: "norma/0.4" },
	// Refused, then a traversal that misses and a source-control probe answered 200: every stage.
	{ traceId: "d1", path: "/.env", status: "403", client: "198.51.100.40", offsetMs: 30_000 },
	{
		traceId: "d2",
		path: "/download",
		query: "file=../../etc/passwd",
		status: "404",
		client: "198.51.100.40",
		offsetMs: 120_000,
	},
	{ traceId: "d3", path: "/.git/config", status: "200", client: "198.51.100.40", offsetMs: 150_000 },
]

const mapLiteral = (entries: Record<string, string>) =>
	`map(${Arr.join(
		Arr.map(Rec.toEntries(entries), ([key, value]) => `'${key}', '${value}'`),
		", ",
	)})`

const insert = (spans: ReadonlyArray<SeedSpan>, orgId: string) =>
	clickhouseExec(
		`INSERT INTO traces
		 (OrgId, Timestamp, TraceId, SpanId, ParentSpanId, SpanName, SpanKind, ServiceName, Duration, StatusCode, StatusMessage, SampleRate, SpanAttributes, ResourceAttributes)
		 VALUES\n${Arr.join(
				Arr.map(spans, (span, index) => {
					const service = span.service ?? "api"
					const attributes = Rec.fromEntries(
						Arr.filter(
							[
								["url.path", span.path],
								["url.query", span.query],
								["http.response.status_code", span.status],
								["client.address", span.client],
								["user_agent.original", span.userAgent],
							],
							(entry): entry is [string, string] => entry[1] !== undefined,
						),
					)
					const resource = mapLiteral({
						"service.name": service,
						...(span.resource ?? NODE_RESOURCE),
					})
					return `('${orgId}', '${chDateTime(BASE_MS + (span.offsetMs ?? index * 1000))}', '${span.traceId}', 'span-${span.traceId}', '', 'GET', '${span.kind ?? "Server"}', '${service}', 1000, 'Unset', '', 1, ${mapLiteral(attributes)}, ${resource})`
				}),
				"\n,",
			)}`,
		database,
	)

const runJson = async (sql: string): Promise<ReadonlyArray<Record<string, unknown>>> => {
	const body = await clickhouseExec(`${sql} FORMAT JSON`, database, {
		output_format_json_quote_64bit_integers: "0",
	})
	return (JSON.parse(body) as { readonly data?: ReadonlyArray<Record<string, unknown>> }).data ?? []
}

const window = {
	orgId: ORG_ID,
	startTime: chDateTime(BASE_MS - 60_000),
	endTime: chDateTime(BASE_MS + 300_000),
}
/** A compiled read, run and decoded through the query's own row schema. */
const read = async <T>(compiled: CH.CompiledQuery<T>): Promise<ReadonlyArray<T>> =>
	Effect.runSync(compiled.decodeRows(await runJson(Str.replace(/\s*FORMAT JSON\s*$/, "")(compiled.sql))))

describe.skipIf(!clickhouseE2eEnabled)("security telemetry materialization", () => {
	beforeAll(async () => {
		await clickhouseExec(`CREATE DATABASE ${database}`)
		await applyRealMigrations(database)
		await insert(SPANS, ORG_ID)
		await insert(SPANS.slice(0, 1), OTHER_ORG_ID)
	}, 180_000)

	afterAll(async () => {
		await clickhouseExec(`DROP DATABASE IF EXISTS ${database}`)
	}, 30_000)

	it("keeps probe and scanner Server spans only, with the matched signature", async () => {
		const rows = await runJson(
			`SELECT TraceId, Signature, Scanner, Path, HttpStatus, ClientAddress
			 FROM scanner_requests WHERE OrgId = '${ORG_ID}' ORDER BY TraceId`,
		)
		assert.deepStrictEqual(
			Arr.map(rows, (row) => [
				row.TraceId,
				row.Signature,
				row.Scanner,
				row.Path,
				row.HttpStatus,
				row.ClientAddress,
			]),
			[
				["a2", "/server-status", "", "/server-status", 403, "203.0.113.7"],
				["d1", "/.env", "", "/.env", 403, "198.51.100.40"],
				["d2", "../", "", "/download", 404, "198.51.100.40"],
				["d3", "/.git/", "", "/.git/config", 200, "198.51.100.40"],
				["p1", "/.env", "", "/.env", 404, "203.0.113.7"],
				["p2", "/.git/", "", "/.git/config", 404, "203.0.113.7"],
				["p3", "/wp-login.php", "", "/wp-login.php", 404, "198.51.100.2"],
				["p4", "/.env", "", "/api/.ENV.production", 200, "203.0.113.7"],
				["p5", "/wp-login.php", "", "/wp-login.php", 200, "198.51.100.2"],
				["q1", "../", "", "/index.php", 404, "203.0.113.7"],
				["q2", "/etc/passwd", "", "/", 200, ""],
				["q3", "/.env", "", "/.git/HEAD", 200, ""],
				["s1", "", "ZGrab", "/", 200, "192.0.2.9"],
				["s2", "/.git/", "", "/.git/HEAD", 404, "192.0.2.9"],
				["s3", "", "Nuclei", "/", 200, "192.0.2.9"],
				["w1", "../", "", "/wp-content/plugins/x/../../../etc/passwd", 404, "203.0.113.7"],
				["x1", "", "ARTEX", "/", 200, "192.0.2.61"],
				["x2", "", "norma agent SDK", "/pricing", 200, "192.0.2.62"],
				["x3", "", "Nuclei", "/", 200, "192.0.2.61"],
			],
		)
	})

	it("matches every catalog signature the write filter compiles", async () => {
		const probeDb = `${database}_catalog`
		await clickhouseExec(`CREATE DATABASE ${probeDb}`)
		await applyRealMigrations(probeDb)
		const values = Arr.join(
			Arr.map(
				PROBE_SIGNATURES,
				(signature, index) =>
					`('${ORG_ID}', '${chDateTime(BASE_MS + index * 1000)}', 'c${index}', 's${index}', '', 'GET', 'Server', 'api', 1, 'Unset', '', 1, map('url.path', ${signature.anchored === true ? `'${signature.token}y'` : `'/x${signature.token}y'`}), map())`,
			),
			",",
		)
		await clickhouseExec(
			`INSERT INTO traces (OrgId, Timestamp, TraceId, SpanId, ParentSpanId, SpanName, SpanKind, ServiceName, Duration, StatusCode, StatusMessage, SampleRate, SpanAttributes, ResourceAttributes) VALUES ${values}`,
			probeDb,
		)
		const body = await clickhouseExec(
			`SELECT Signature FROM scanner_requests ORDER BY Signature FORMAT JSON`,
			probeDb,
		)
		await clickhouseExec(`DROP DATABASE IF EXISTS ${probeDb}`)
		const stored = Arr.map(
			(JSON.parse(body) as { data: ReadonlyArray<{ Signature: string }> }).data,
			(row) => row.Signature,
		)
		assert.deepStrictEqual(
			stored,
			Arr.sort(
				Arr.map(PROBE_SIGNATURES, (signature) => signature.token),
				Order.String,
			),
		)
	}, 180_000)

	it("lists only the critical probes the service answered", async () => {
		const rows = await read(CH.compileUnsafe(CH.scannerExposedQuery(), window))
		assert.deepStrictEqual(
			Arr.map(rows, (row) => [row.path, row.signature, row.httpStatus, row.sampleTraceId]),
			[
				["/.git/config", "/.git/", 200, "d3"],
				["/.git/HEAD", "/.git/", 200, "q3"],
				["/api/.ENV.production", "/.env", 200, "p4"],
			],
		)
	})

	it("counts requests and answers per signature, and sources by address", async () => {
		const signatures = await read(CH.compileUnsafe(CH.scannerSignaturesQuery(), window))
		const bySignature = Rec.fromEntries(
			Arr.map(signatures, (row): readonly [string, ReadonlyArray<unknown>] => [
				String(row.signature),
				[row.requests, row.inPath, row.answered, row.sources],
			]),
		)
		assert.deepStrictEqual(bySignature, {
			"/.env": [3, 3, 1, 2],
			"/.git/": [4, 4, 2, 3],
			"/wp-login.php": [2, 2, 1, 1],
			"/server-status": [1, 1, 0, 1],
			// q1 and d2 hide traversal in the query; w1 has it in the path.
			"../": [3, 1, 0, 2],
			"/etc/passwd": [1, 0, 0, 0],
			"": [5, 0, 5, 3],
		})
		const sources = await read(CH.compileUnsafe(CH.scannerSourcesQuery(), window))
		assert.deepStrictEqual(
			Arr.map(sources, (row) => [
				row.clientAddress,
				row.requests,
				row.signatures,
				row.scanner,
				row.userAgent,
			]),
			[
				["192.0.2.61", 2, 0, "Nuclei", "Nuclei - Open-source project"],
				["203.0.113.7", 6, 4, "", ""],
				["192.0.2.9", 3, 1, "ZGrab", "Mozilla/5.0 zgrab/0.x"],
				["198.51.100.40", 3, 3, "", ""],
				["198.51.100.2", 2, 1, "", ""],
				["192.0.2.62", 1, 0, "norma agent SDK", "norma/0.4"],
			],
		)
		// 203.0.113.7 sweeps with exploit paths but nothing gets through after its 403; 198.51.100.40
		// is answered 200 two minutes after one. The agent sorts first and is named past Nuclei.
		assert.deepStrictEqual(
			Arr.map(sources, (row) => {
				const stages = attackStagesOf(row)
				return [
					row.clientAddress,
					stages,
					row.agent,
					attackChainReasons({ agent: row.agent, stages }).length > 0,
				]
			}),
			[
				["192.0.2.61", [], "ARTEX", true],
				["203.0.113.7", ["sweep", "exploit"], "", false],
				["192.0.2.9", [], "", false],
				["198.51.100.40", ["sweep", "exploit", "persisted"], "", true],
				["198.51.100.2", [], "", false],
				["192.0.2.62", [], "", false],
			],
		)
	})

	it("rolls runtimes up per service and reads them back", async () => {
		const rows = await read(CH.compileUnsafe(CH.runtimeVersionsQuery(), window))
		assert.deepStrictEqual(
			Arr.map(rows, (row) => [
				row.service,
				row.runtimeName,
				row.runtimeVersion,
				row.executableName,
				row.spans,
			]),
			[
				["api", "nodejs", "18.20.8", "", 21],
				["billing", "cpython", "3.12.4", "", 1],
				["edge", "workerd", "", "", 2],
				["worker", "nodejs", "24.3.0", "bun", 1],
			],
		)
	})
})
