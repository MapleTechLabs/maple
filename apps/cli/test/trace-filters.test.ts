// Trace and log filters on the real ClickHouse engine (chDB): a filter on either spelling of a
// renamed semconv key matches rows stored under the other, `span.kind` / `status.code` /
// `status.message` read the span's own columns, and `has` matches an element of a JSON array.

import { afterAll, beforeAll, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { baselineWarehouseCapabilities } from "@maple/query-engine"
import { compileUnsafe, traceListQuery, type TraceListOpts } from "@maple/query-engine/ch"
import { compiledQueryOf, normalizeSqlForClickHouseClient } from "@maple/query-engine/execution"
import { buildBreakdownQuerySpec } from "@maple/query-engine/query-builder"
import { makeQueryEngineExecute, type QueryEngineWarehouse } from "@maple/query-engine/runtime"
import schemaSql from "@maple/local-server/schema/local-schema.sql" with { type: "text" }
import { Chdb } from "@maple/local-server/chdb"
import { OrgId } from "@maple/domain"
import { QueryEngineExecuteRequest, type TracesFilters } from "@maple/domain/query-engine"
import { Array as Arr, DateTime, Effect, Option, Record as Rec, Schema, String as Str } from "effect"
import { describeWithChdb } from "./libchdb-test-support"

const ORG = "org_trace_filters"
const OTHER_ORG = "org_trace_filters_other"
const tenant = { orgId: Schema.decodeSync(OrgId)(ORG) }

// Now-relative so the tables' TTL keeps the rows; one whole hour, two hours back.
const HOUR_MS = 3_600_000
const START_MS = Math.floor(DateTime.toEpochMillis(DateTime.nowUnsafe()) / HOUR_MS) * HOUR_MS - 2 * HOUR_MS
const chDateTime = (ms: number): string =>
	Str.slice(0, 19)(Str.replace("T", " ")(DateTime.formatIso(DateTime.makeUnsafe(ms))))
const window = { startTime: chDateTime(START_MS), endTime: chDateTime(START_MS + HOUR_MS - 1000) }

const quote = (value: string) => `'${Str.replace(/[\\']/g, "\\$&")(value)}'`
const mapLiteral = (entries: Record<string, string> = {}) =>
	`map(${Arr.join(
		Arr.flatMap(Rec.toEntries(entries), ([key, value]) => [quote(key), quote(value)]),
		", ",
	)})`

interface Seed {
	readonly org?: string
	/** Unique per row: the span name of a span, the service of a log. */
	readonly name: string
	/** The seed whose trace this span joins as a child; a seed without one is a root span. */
	readonly childOf?: string
	readonly kind?: string
	readonly status?: string
	readonly statusMessage?: string
	readonly attributes?: Record<string, string>
	readonly resource?: Record<string, string>
}

const TRICKY = ["a/b", 'say "hi"', "it's", "back\\slash", "ünï", "two words"]

const seeds: ReadonlyArray<Seed> = [
	// Each renamed key under one spelling only.
	{ name: "url-new", kind: "Client", attributes: { "url.full": "https://a.test/x" } },
	{
		name: "url-old",
		kind: "Client",
		status: "Error",
		statusMessage: "upstream timeout",
		attributes: { "http.url": "https://a.test/x" },
	},
	{ name: "db-new", attributes: { "db.query.text": "SELECT 1" } },
	{ name: "db-old", attributes: { "db.statement": "SELECT 1" } },
	// Dual emission with different values: the typed spelling is the one compared.
	{ name: "db-dual", attributes: { "db.system": "mssql", "db.system.name": "microsoft.sql_server" } },
	{ name: "runtime-new", resource: { "container.runtime.name": "containerd" } },
	{ name: "runtime-old", resource: { "container.runtime": "containerd" } },
	{ name: "server-ok", kind: "Server", status: "Ok" },
	{ name: "consumer-unset", kind: "Consumer", status: "Unset" },
	// A child whose kind and status differ from its root's: the trace list reads the root only.
	{ name: "server-ok-child", childOf: "server-ok", kind: "Producer", status: "Error" },
	// Old instrumentation: two keys that both renamed to `server.port`, on one server span.
	{ name: "port-legacy", attributes: { "net.host.port": "8080", "net.peer.port": "54321" } },
	{ name: "port-typed", attributes: { "server.port": "443", "net.host.port": "8080" } },
	{
		name: "authority-legacy",
		attributes: { "url.authority": "api.pay.test:443", "net.peer.name": "api.pay.test" },
	},
	// An attribute that happens to be called `span.kind` is not the span's kind.
	{ name: "kind-attribute", kind: "Internal", attributes: { "span.kind": "Client" } },
	{ name: "tags-strings", attributes: { tags: '["blue","green"]' } },
	{ name: "tags-numbers", attributes: { tags: "[1,2,3,true]" } },
	{ name: "tags-tricky", attributes: { tags: JSON.stringify(TRICKY) } },
	{ name: "tags-spaced", attributes: { tags: '[ "blue" , "x" ]' } },
	// Another writer's escapes for the same elements.
	{ name: "tags-escaped", attributes: { tags: '["a\\/b","\\u0062lue"]' } },
	{ name: "tags-nested", attributes: { tags: '[["blue"],{"blue":1}]' } },
	// Not arrays: never a match, never an error.
	{ name: "tags-scalar", attributes: { tags: "blue" } },
	{ name: "tags-quoted-scalar", attributes: { tags: '"blue"' } },
	{ name: "tags-broken", attributes: { tags: '["blue"' } },
	{ name: "tags-object", attributes: { tags: '{"blue":["blue"]}' } },
	{ name: "tags-empty", attributes: { tags: "" } },
	{
		org: OTHER_ORG,
		name: "other-org",
		kind: "Client",
		status: "Error",
		attributes: { "url.full": "https://a.test/x", tags: '["blue"]' },
	},
]

const names = (...suffixes: string[]) => [...suffixes].sort()
const at = (index: number) => chDateTime(START_MS + 60_000 * (index + 1))
const hex = (index: number, width: number) => Str.padStart(width, "0")((index + 1).toString(16))

/** The index of the seed that roots this seed's trace: its own, unless it is a child. */
const rootIndex = (seed: Seed, index: number) =>
	Option.getOrElse(
		Arr.findFirstIndex(seeds, (other) => other.name === seed.childOf),
		() => index,
	)
const rootSeeds = Arr.filter(seeds, (seed) => seed.org === undefined && seed.childOf === undefined)

const spanRow = (seed: Seed, index: number) =>
	`(${quote(seed.org ?? ORG)}, ${quote(at(index))}, ${quote(hex(rootIndex(seed, index), 32))}, ${quote(hex(index, 16))}, ${quote(seed.childOf === undefined ? "" : hex(rootIndex(seed, index), 16))}, ${quote(seed.name)}, ${quote(seed.kind ?? "Internal")}, 'svc', 1000000, ${quote(seed.status ?? "Unset")}, ${quote(seed.statusMessage ?? "")}, 1, '', ${mapLiteral(seed.attributes)}, ${mapLiteral(seed.resource)})`

const logRow = (seed: Seed, index: number) =>
	`(${quote(seed.org ?? ORG)}, ${quote(at(index))}, ${quote(at(index))}, ${quote(seed.name)}, 'INFO', 9, 'log', ${mapLiteral(seed.attributes)}, ${mapLiteral(seed.resource)})`

const decodeRequest = Schema.decodeUnknownSync(Schema.fromJsonString(QueryEngineExecuteRequest))
const decodeJsonLine = Schema.decodeUnknownSync(
	Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
)
const TraceIdRow = Schema.Struct({ traceId: Schema.String })
const decodeTraceId = Schema.decodeUnknownSync(TraceIdRow)

type Draft = Parameters<typeof buildBreakdownQuerySpec>[0]

describeWithChdb("trace and log filters on chDB", () => {
	let root: string | undefined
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

	/** The rows a where clause keeps, by seed name: a count per span name (traces) or service (logs). */
	const matching = async (dataSource: "traces" | "logs", whereClause: string) => {
		const draft: Draft = {
			id: "q",
			name: "A",
			dataSource,
			aggregation: "count",
			whereClause,
			stepInterval: "1h",
			addOns: { groupBy: true, having: false, orderBy: false, limit: true, legend: false },
			groupBy: [dataSource === "traces" ? "span.name" : "service.name"],
			limit: "100",
		}
		const built = buildBreakdownQuerySpec(draft)
		expect(built.error).toBeNull()
		expect(built.warnings).toEqual([])
		// The built spec goes over the wire as JSON, as a dashboard widget sends it.
		const request = decodeRequest(JSON.stringify({ ...window, query: built.query }))
		const response = await Effect.runPromise(execute(tenant, request))
		expect(response.result.kind).toBe("breakdown")
		return response.result.kind === "breakdown"
			? Arr.map(response.result.data, (entry) => entry.name).sort()
			: []
	}
	const spans = (whereClause: string) => matching("traces", whereClause)
	const logs = (whereClause: string) => matching("logs", whereClause)

	/** The traces page's list read: seed names of the traces it returns. */
	const traceList = async (opts: TraceListOpts) => {
		const { sql } = compileUnsafe(traceListQuery({ limit: 100, ...opts }), {
			orgId: tenant.orgId,
			...window,
		})
		const rows = await Effect.runPromise(runRows(sql))
		const byTraceId = Rec.fromEntries(
			Arr.flatMap(seeds, (seed, index) =>
				seed.childOf === undefined ? [[hex(index, 32), seed.name] as const] : [],
			),
		)
		return Arr.map(rows, (row) => byTraceId[decodeTraceId(row).traceId] ?? "unknown").sort()
	}

	beforeAll(() => {
		root = mkdtempSync(join(tmpdir(), "maple-trace-filters-"))
		db = Chdb.open({ dataDir: join(root, "data"), schemaSql })
		db.exec(
			`INSERT INTO traces (OrgId, Timestamp, TraceId, SpanId, ParentSpanId, SpanName, SpanKind, ServiceName, Duration, StatusCode, StatusMessage, SampleRate, TraceState, SpanAttributes, ResourceAttributes) VALUES ${Arr.join(Arr.map(seeds, spanRow), ", ")}`,
		)
		db.exec(
			`INSERT INTO logs (OrgId, Timestamp, TimestampTime, ServiceName, SeverityText, SeverityNumber, Body, LogAttributes, ResourceAttributes) VALUES ${Arr.join(Arr.map(seeds, logRow), ", ")}`,
		)
	})

	afterAll(() => {
		db?.close()
		if (root !== undefined) rmSync(root, { recursive: true, force: true })
	})

	test("a span filter on the new spelling matches rows stored under the old one, and the reverse", async () => {
		expect(await spans('url.full = "https://a.test/x"')).toEqual(names("url-new", "url-old"))
		expect(await spans('http.url = "https://a.test/x"')).toEqual(names("url-new", "url-old"))
		expect(await spans('attr.db.query.text = "SELECT 1"')).toEqual(names("db-new", "db-old"))
		expect(await spans('attr.db.statement = "SELECT 1"')).toEqual(names("db-new", "db-old"))
		expect(await spans("db.query.text contains select")).toEqual(names("db-new", "db-old"))
		expect(await spans("http.url exists")).toEqual(names("url-new", "url-old"))
	})

	test("a log filter matches either spelling too", async () => {
		expect(await logs('attr.url.full = "https://a.test/x"')).toEqual(names("url-new", "url-old"))
		expect(await logs('attr.http.url = "https://a.test/x"')).toEqual(names("url-new", "url-old"))
		expect(await logs('attr.db.statement = "SELECT 1"')).toEqual(names("db-new", "db-old"))
		expect(await logs("attr.db.query.text exists")).toEqual(names("db-new", "db-old"))
	})

	test("a resource filter matches either spelling, on spans and logs", async () => {
		const both = names("runtime-new", "runtime-old")
		expect(await spans('resource.container.runtime = "containerd"')).toEqual(both)
		expect(await spans('resource.container.runtime.name = "containerd"')).toEqual(both)
		expect(await logs('resource.container.runtime = "containerd"')).toEqual(both)
		expect(await logs('resource.container.runtime.name = "containerd"')).toEqual(both)
	})

	test("the typed spelling is compared when a row carries both with different values", async () => {
		expect(await spans('db.system = "mssql"')).toEqual(["db-dual"])
		expect(await spans('db.system.name = "microsoft.sql_server"')).toEqual(["db-dual"])
		expect(await spans('db.system.name = "mssql"')).toEqual([])
	})

	test("a current key that several old keys renamed to matches any of them when it is absent", async () => {
		// `net.peer.port` comes first in the table, but the server's own port is `net.host.port`.
		expect(await spans("attr.server.port = 8080")).toEqual(["port-legacy"])
		expect(await spans("attr.server.port = 54321")).toEqual(["port-legacy"])
		expect(await spans("attr.server.port < 9000")).toEqual(names("port-legacy", "port-typed"))
		// The typed key wins where the row carries it.
		expect(await spans("attr.server.port = 443")).toEqual(["port-typed"])
		expect(await spans("attr.server.port != 8080 AND attr.server.port exists")).toEqual(["port-typed"])
		expect(await spans("attr.net.host.port = 8080")).toEqual(names("port-legacy", "port-typed"))
		// The service map names this target by `url.authority`; its drill filters on `server.address`.
		expect(await spans('attr.server.address = "api.pay.test:443"')).toEqual(["authority-legacy"])
		expect(await spans('attr.server.address = "api.pay.test"')).toEqual(["authority-legacy"])
		expect(await spans('attr.server.address = ""')).not.toContain("authority-legacy")
		expect(await logs("attr.server.port = 8080")).toEqual(["port-legacy"])
	})

	test("span.kind reads the span's kind in any casing, not an attribute of that name", async () => {
		expect(await spans("span.kind = Client")).toEqual(names("url-new", "url-old"))
		expect(await spans("span.kind = client")).toEqual(names("url-new", "url-old"))
		expect(await spans("Span.Kind = SPAN_KIND_CLIENT")).toEqual(names("url-new", "url-old"))
		expect(await spans("(span.kind = server OR span.kind = CONSUMER)")).toEqual(
			names("consumer-unset", "server-ok"),
		)
		expect(await spans("span.kind != internal")).toEqual(
			names("consumer-unset", "server-ok", "server-ok-child", "url-new", "url-old"),
		)
		expect(await spans("span.kind contains sum")).toEqual(["consumer-unset"])
		// Under `attr.` the same name is the attribute, alone or in a group with the field.
		expect(await spans('attr.span.kind = "Client"')).toEqual(["kind-attribute"])
		expect(await spans('(span.kind = consumer OR attr.span.kind = "Client")')).toEqual(
			names("consumer-unset", "kind-attribute"),
		)
		expect(await spans("attr.span.kind exists")).toEqual(["kind-attribute"])
		expect(
			await traceList({
				attributeFilters: [{ key: "attr.span.kind", mode: "equals", value: "Client" }],
			}),
		).toEqual(["kind-attribute"])
	})

	test("status.code and status.message read the span's status", async () => {
		expect(await spans("status.code = error")).toEqual(names("server-ok-child", "url-old"))
		expect(await spans("status.code = ERROR")).toEqual(names("server-ok-child", "url-old"))
		expect(await spans("status.code = STATUS_CODE_OK")).toEqual(["server-ok"])
		expect(await spans("status.code != unset")).toEqual(names("server-ok", "server-ok-child", "url-old"))
		expect(await spans("status.message contains TIMEOUT")).toEqual(["url-old"])
		expect(await spans('status.message = "upstream timeout"')).toEqual(["url-old"])
		expect(await spans("status.message exists")).toEqual(["url-old"])
		expect(await spans("status.message !exists AND span.kind = client")).toEqual(["url-new"])
		expect(await spans("span.kind = client AND status.code = error")).toEqual(["url-old"])
	})

	test("on logs the same keys stay attributes", async () => {
		expect(await logs('attr.span.kind = "Client"')).toEqual(["kind-attribute"])
	})

	test("has matches an element of the stored JSON array", async () => {
		expect(await spans('attr.tags has "blue"')).toEqual(
			names("tags-escaped", "tags-spaced", "tags-strings"),
		)
		expect(await spans("tags has green")).toEqual(["tags-strings"])
		expect(await spans("attr.tags has 2")).toEqual(["tags-numbers"])
		expect(await spans("attr.tags has true")).toEqual(["tags-numbers"])
		// An element, never a substring of one or of the text.
		expect(await spans("attr.tags has blu")).toEqual([])
		expect(await spans("attr.tags has 12")).toEqual([])
	})

	test("has matches values that need escaping in SQL or in JSON", async () => {
		expect(await spans('attr.tags has "a/b"')).toEqual(names("tags-escaped", "tags-tricky"))
		expect(await spans("attr.tags has 'say \"hi\"'")).toEqual(["tags-tricky"])
		expect(await spans('attr.tags has "it\'s"')).toEqual(["tags-tricky"])
		expect(await spans('attr.tags has "back\\slash"')).toEqual(["tags-tricky"])
		expect(await spans('attr.tags has "ünï"')).toEqual(["tags-tricky"])
		expect(await spans('attr.tags has "two words"')).toEqual(["tags-tricky"])
		expect(await spans('attr.tags has "\') OR 1=1 --"')).toEqual([])
	})

	test("an attribute that is not an array never matches and never errors", async () => {
		const matched = await spans('attr.tags has "blue"')
		expect(
			Arr.intersection(matched, [
				"tags-scalar",
				"tags-quoted-scalar",
				"tags-broken",
				"tags-object",
				"tags-empty",
				"tags-nested",
			]),
		).toEqual([])
		expect(await spans('attr.missing has "blue"')).toEqual([])
	})

	test("has on a span field reads as equality: a field holds one value", async () => {
		const clients = await spans('span.kind = "Client"')
		expect(clients.length).toBeGreaterThan(0)
		expect(await spans('span.kind has "Client"')).toEqual(clients)
		expect(await spans('span.kind !has "Client"')).toEqual(await spans('span.kind != "Client"'))
		expect(await spans('status.code has "Error"')).toEqual(await spans('status.code = "Error"'))
		// A whole message, not a word of it.
		expect(await spans('status.message has "upstream"')).toEqual(
			await spans('status.message = "upstream"'),
		)
	})

	test("!has keeps every row without the element, absent attribute included", async () => {
		const withBlue = names("tags-escaped", "tags-spaced", "tags-strings")
		const expected = Arr.filter(
			Arr.map(
				Arr.filter(seeds, (seed) => seed.org === undefined),
				(seed) => seed.name,
			),
			(name) => !Arr.contains(withBlue, name),
		).sort()
		expect(await spans('attr.tags !has "blue"')).toEqual(expected)
	})

	test("has works on log and resource attributes", async () => {
		expect(await logs('attr.tags has "blue"')).toEqual(
			names("tags-escaped", "tags-spaced", "tags-strings"),
		)
		expect(await logs('attr.tags has "a/b"')).toEqual(names("tags-escaped", "tags-tricky"))
		expect(await spans('resource.container.runtime has "containerd"')).toEqual([])
	})

	/** One line per facet value, sorted: the union returns them in no fixed order. */
	const facets = async (filters: TracesFilters) => {
		const request = decodeRequest(
			JSON.stringify({ ...window, query: { kind: "facets", source: "traces", filters } }),
		)
		const { result } = await Effect.runPromise(execute(tenant, request))
		expect(result.kind).toBe("facets")
		return result.kind === "facets"
			? Arr.map(result.data, (item) => `${item.facetType} ${item.name} ${item.count}`).sort()
			: []
	}

	test("trace facets count a kind or status filter by the root span, like the list under them", async () => {
		// Only a child span is a Producer, and the list shows no trace for it: neither do the counts.
		expect(
			await facets({ attributeFilters: [{ key: "span.kind", mode: "equals", value: "producer" }] }),
		).toEqual(["errorCount error 0"])
		// One root is in error; the errored child of `server-ok` does not add its trace.
		const errored = await facets({
			attributeFilters: [{ key: "status.code", mode: "equals", value: "error" }],
		})
		expect(errored.length).toBeGreaterThan(0)
		expect(Arr.filter(errored, (line) => !Str.endsWith(" 1")(line))).toEqual([])
		expect(Arr.filter(errored, (line) => Str.includes("server-ok")(line))).toEqual([])
	})

	test("trace facets leave out a set or an exclusion on a custom key instead of reversing it", async () => {
		const unfiltered = await facets({})
		// Read through the single equals slot, the set became `SpanKind = ''` and the exclusion an inclusion.
		expect(
			await facets({
				attributeFilters: [{ key: "span.kind", mode: "in", values: ["Client", "Server"] }],
			}),
		).toEqual(unfiltered)
		expect(
			await facets({
				attributeFilters: [{ key: "status.code", mode: "equals", value: "error", negated: true }],
			}),
		).toEqual(unfiltered)
	})

	test("trace facets ignore a has filter, which they cannot express, instead of reading it as equals", async () => {
		const unfiltered = await facets({})
		expect(unfiltered.length).toBeGreaterThan(0)
		// Read as `tags = 'blue'` it would count the one trace whose attribute is that plain text.
		expect(await facets({ attributeFilters: [{ key: "tags", mode: "has", value: "blue" }] })).toEqual(
			unfiltered,
		)
	})

	test("the trace list serves kind and status code from the root span, in any casing", async () => {
		const clients = names("url-new", "url-old")
		expect(
			await traceList({ attributeFilters: [{ key: "span.kind", mode: "equals", value: "client" }] }),
		).toEqual(clients)
		expect(
			await traceList({
				attributeFilters: [{ key: "span.kind", mode: "in", values: ["SERVER", "consumer"] }],
			}),
		).toEqual(names("consumer-unset", "server-ok"))
		expect(
			await traceList({ attributeFilters: [{ key: "status.code", mode: "equals", value: "error" }] }),
		).toEqual(["url-old"])
		expect(
			await traceList({
				attributeFilters: [{ key: "status.code", mode: "equals", value: "ok", negated: true }],
			}),
		).toHaveLength(rootSeeds.length - 1)
		// The child of `server-ok` is a Producer in error: neither makes its trace one.
		expect(
			await traceList({ attributeFilters: [{ key: "span.kind", mode: "equals", value: "producer" }] }),
		).toEqual([])
		expect(await spans("span.kind = producer")).toEqual(["server-ok-child"])
		// Off the root-span MV: the status message, a renamed key and an array element.
		expect(
			await traceList({
				attributeFilters: [{ key: "status.message", mode: "contains", value: "timeout" }],
			}),
		).toEqual(["url-old"])
		expect(
			await traceList({
				attributeFilters: [{ key: "url.full", mode: "equals", value: "https://a.test/x" }],
			}),
		).toEqual(clients)
		expect(await traceList({ attributeFilters: [{ key: "tags", mode: "has", value: "blue" }] })).toEqual(
			names("tags-escaped", "tags-spaced", "tags-strings"),
		)
	})
})
