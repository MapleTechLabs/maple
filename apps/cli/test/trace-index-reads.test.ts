// The reads `trace_index` and `span_links` answer, on a real ClickHouse engine: a trace with no
// stored root is listed once and marked, the list sorts and filters by span count, the root facet
// counts each trace once, and `linkedFrom` finds the spans whose links point at a trace.

import { afterAll, beforeAll, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Array as Arr, DateTime, Effect, Schema, String as Str } from "effect"
import schemaSql from "@maple/local-server/schema/local-schema.sql" with { type: "text" }
import { OrgId, UserId } from "@maple/primitives"
import { Chdb } from "@maple/local-server/chdb"
import { decodeJsonEachRow } from "@maple/local-server/chdb-rows"
import * as CH from "@maple/query-engine/ch"
import {
	compiledQueryOf,
	makeWarehouseExecutor,
	normalizeSqlForClickHouseClient,
	type WarehouseSqlClient,
	WarehouseDriverError,
} from "@maple/query-engine/execution"
import {
	linkedFrom,
	traceIndexMeasures,
	WarehouseExecutor,
	type LinkedFromInput,
} from "@maple/query-engine/observability"
import { describeWithChdb } from "./libchdb-test-support"

const ORG = Schema.decodeSync(OrgId)("org_trace_index_reads")
const OTHER_ORG = "org_trace_index_reads_other"
/** Holds one trace indexed across the deploy that added the measures. */
const CUTOVER_ORG = Schema.decodeSync(OrgId)("org_trace_index_reads_cutover")
/** A rooted trace: its root was indexed before the measures existed, its child after. */
const CUTOVER = "c1a00000000000000000000000000010"
/** A stored root and two children across two services. */
const ROOTED = "c1a0000000000000000000000000000a"
/** Two spans whose parent was never stored. */
const ROOTLESS = "c1a0000000000000000000000000000b"
/** A stored root and five children. */
const BIG = "c1a0000000000000000000000000000c"
/** A rooted trace whose index rows predate the span count and root marker. */
const OLD = "c1a0000000000000000000000000000d"
const ROOTED_ROOT = "c1a000000000a001"
const ROOTED_CHILD = "c1a000000000a002"
const LINKER = "c1a000000000c002"
/** An hour ago on the second: recent, so the table's TTL keeps it. */
const AT_MS = Math.floor(DateTime.nowUnsafe().epochMilliseconds / 1000) * 1000 - 3_600_000

/** `YYYY-MM-DD HH:MM:SS.mmm`, UTC. */
const ts = (ms: number) =>
	Str.slice(0, 23)(Str.replace("T", " ")(DateTime.formatIso(DateTime.makeUnsafe(ms))))
const seconds = (ms: number) => Str.slice(0, 19)(ts(ms))
const window = { startTime: seconds(AT_MS - 600_000), endTime: seconds(AT_MS + 600_000) }

const quote = (value: string) => `'${value}'`
const strings = (values: ReadonlyArray<string>) => `[${Arr.join(Arr.map(values, quote), ", ")}]`

interface SeedSpan {
	readonly orgId?: string
	readonly traceId: string
	readonly spanId: string
	readonly parentSpanId: string
	readonly service: string
	readonly offsetMs: number
	readonly linksTraceId?: ReadonlyArray<string>
	readonly linksSpanId?: ReadonlyArray<string>
}

const COLUMNS =
	"OrgId, Timestamp, TraceId, SpanId, ParentSpanId, SpanName, SpanKind, ServiceName, Duration, StatusCode, LinksTraceId, LinksSpanId"

const row = (span: SeedSpan) =>
	`(${quote(span.orgId ?? ORG)}, ${quote(ts(AT_MS + span.offsetMs))}, ${quote(span.traceId)}, ${quote(span.spanId)}, ${quote(span.parentSpanId)}, 'work', 'Internal', ${quote(span.service)}, 20000000, 'Ok', ${strings(span.linksTraceId ?? [])}, ${strings(span.linksSpanId ?? [])})`

const children = (traceId: string, parentSpanId: string, service: string, offsetMs: number, count: number) =>
	Arr.makeBy(count, (index): SeedSpan => ({
		traceId,
		spanId: `${Str.slice(0, 13)(parentSpanId)}${index + 3}ff`,
		parentSpanId,
		service,
		offsetMs: offsetMs + index + 1,
	}))

const SPANS: ReadonlyArray<SeedSpan> = [
	{ traceId: ROOTED, spanId: ROOTED_ROOT, parentSpanId: "", service: "api", offsetMs: 0 },
	{ traceId: ROOTED, spanId: ROOTED_CHILD, parentSpanId: ROOTED_ROOT, service: "api", offsetMs: 5 },
	{
		traceId: ROOTED,
		spanId: "c1a000000000a003",
		parentSpanId: ROOTED_ROOT,
		service: "worker",
		offsetMs: 9,
	},
	// The parent `c1a000000000b0ff` was never stored.
	{
		traceId: ROOTLESS,
		spanId: "c1a000000000b001",
		parentSpanId: "c1a000000000b0ff",
		service: "worker",
		offsetMs: 60_000,
	},
	{
		traceId: ROOTLESS,
		spanId: "c1a000000000b002",
		parentSpanId: "c1a000000000b0ff",
		service: "worker",
		offsetMs: 60_010,
	},
	{ traceId: BIG, spanId: "c1a000000000c001", parentSpanId: "", service: "checkout", offsetMs: 120_000 },
	// Links to one span of ROOTED, to ROOTLESS with no span named (uneven arrays), and to nothing.
	{
		traceId: BIG,
		spanId: LINKER,
		parentSpanId: "c1a000000000c001",
		service: "checkout",
		offsetMs: 120_001,
		linksTraceId: [ROOTED, "", ROOTLESS],
		linksSpanId: [ROOTED_CHILD, ""],
	},
	...children(BIG, "c1a000000000c001", "checkout", 120_010, 4),
	{ traceId: OLD, spanId: "c1a000000000d001", parentSpanId: "", service: "api", offsetMs: 180_000 },
	{
		traceId: OLD,
		spanId: "c1a000000000d002",
		parentSpanId: "c1a000000000d001",
		service: "api",
		offsetMs: 180_005,
		linksTraceId: [ROOTED],
		linksSpanId: [ROOTED_ROOT],
	},
	{
		orgId: CUTOVER_ORG,
		traceId: CUTOVER,
		spanId: "c1a0000000010001",
		parentSpanId: "",
		service: "api",
		offsetMs: 300_000,
	},
	{
		orgId: CUTOVER_ORG,
		traceId: CUTOVER,
		spanId: "c1a0000000010002",
		parentSpanId: "c1a0000000010001",
		service: "api",
		offsetMs: 300_005,
	},
	// Another tenant: a rootless trace, and a link to ROOTED.
	{
		orgId: OTHER_ORG,
		traceId: "c1a000000000000000000000000000ee",
		spanId: "c1a000000000e001",
		parentSpanId: "c1a000000000e0ff",
		service: "worker",
		offsetMs: 30_000,
		linksTraceId: [ROOTED],
		linksSpanId: [ROOTED_ROOT],
	},
]

const rowsOf = decodeJsonEachRow(Schema.Record(Schema.String, Schema.Unknown))

describeWithChdb("trace index reads on chDB", () => {
	let root = ""
	let db: Chdb

	/** Run a compiled query and decode its rows through the query's own row schema. */
	const run = <Row>(compiled: CH.CompiledQueryInput<Row>) => {
		const query = compiledQueryOf(compiled)
		return Effect.runSync(query.decodeRows(rowsOf(db.query(normalizeSqlForClickHouseClient(query.sql)))))
	}

	const list = (opts: CH.TraceListOpts) =>
		run(CH.compile(CH.traceListQuery(opts), { orgId: ORG, ...window }))
	const ids = (opts: CH.TraceListOpts) => Arr.map(list(opts), (trace) => trace.traceId)

	beforeAll(() => {
		root = mkdtempSync(join(tmpdir(), "maple-trace-index-reads-"))
		db = Chdb.open({ dataDir: join(root, "data"), schemaSql })
		db.exec(`INSERT INTO traces (${COLUMNS}) VALUES ${Arr.join(Arr.map(SPANS, row), ", ")}`)
		// OLD's index rows as a store wrote them before the three columns existed: all read 0.
		db.exec(`ALTER TABLE trace_index DELETE WHERE TraceId = '${OLD}' SETTINGS mutations_sync = 2`)
		db.exec(
			`INSERT INTO trace_index (OrgId, TraceId, ServiceName, Bucket, MinTimestamp, MaxTimestamp) SELECT OrgId, TraceId, ServiceName, toStartOfFiveMinutes(Timestamp), min(Timestamp), max(Timestamp) FROM traces WHERE TraceId = '${OLD}' GROUP BY 1, 2, 3, 4`,
		)
	})

	afterAll(() => {
		db.close()
		rmSync(root, { recursive: true, force: true })
	})

	test("the materialized view counts each trace's spans and marks a stored root", () => {
		const rows = rowsOf(
			db.query(
				`SELECT TraceId AS traceId, toUInt32(sum(SpanCount)) AS spans, max(HasRoot) AS hasRoot, min(AllSpansCounted) AS counted FROM trace_index WHERE OrgId = '${ORG}' GROUP BY TraceId ORDER BY TraceId FORMAT JSONEachRow`,
			),
		)
		expect(rows).toEqual([
			{ traceId: ROOTED, spans: 3, hasRoot: 1, counted: 1 },
			{ traceId: ROOTLESS, spans: 2, hasRoot: 0, counted: 1 },
			{ traceId: BIG, spans: 6, hasRoot: 1, counted: 1 },
			{ traceId: OLD, spans: 0, hasRoot: 0, counted: 0 },
		])
	})

	test("the default list is the stored roots, none of them marked rootless", () => {
		const rows = list({})
		expect(Arr.map(rows, (trace) => [trace.traceId, trace.spanCount, trace.rootless])).toEqual([
			[OLD, 2, 0],
			[BIG, 6, 0],
			[ROOTED, 3, 0],
		])
	})

	test("a trace with no stored root is listed and marked", () => {
		const rows = list({ root: "missing" })
		expect(rows).toHaveLength(1)
		const [trace] = rows
		expect(trace?.traceId).toBe(ROOTLESS)
		expect(trace?.rootless).toBe(1)
		expect(trace?.spanCount).toBe(2)
		expect(trace?.services).toEqual(["worker"])
		// The earliest stored span stands in for the root.
		expect(trace ? DateTime.toEpochMillis(trace.startTime) : undefined).toBe(AT_MS + 60_000)
	})

	test("listing every trace returns each one once, history included", () => {
		const rows = list({ root: "any" })
		expect(Arr.map(rows, (trace) => [trace.traceId, trace.rootless])).toEqual([
			[OLD, 0],
			[BIG, 0],
			[ROOTLESS, 1],
			[ROOTED, 0],
		])
	})

	test("the list sorts by span count, and skips traces whose count is unknown", () => {
		expect(ids({ sortBy: "spanCount" })).toEqual([BIG, ROOTED])
		expect(ids({ sortBy: "spanCount", sortDir: "asc", root: "any" })).toEqual([ROOTLESS, ROOTED, BIG])
		expect(Arr.map(list({ sortBy: "spanCount", root: "any" }), (trace) => trace.spanCount)).toEqual([
			6, 3, 2,
		])
	})

	test("the list filters by span count", () => {
		expect(ids({ minSpanCount: 3 })).toEqual([BIG, ROOTED])
		expect(ids({ minSpanCount: 3, maxSpanCount: 5 })).toEqual([ROOTED])
		expect(ids({ maxSpanCount: 2, root: "any" })).toEqual([ROOTLESS])
		expect(ids({ minSpanCount: 7, root: "any" })).toEqual([])
	})

	test("root filters still pick the root span, and service filters match any span without one", () => {
		// `worker` is a child of ROOTED, not its root.
		expect(ids({ minSpanCount: 1, serviceName: "checkout" })).toEqual([BIG])
		expect(ids({ minSpanCount: 1, serviceName: "worker" })).toEqual([])
		expect(ids({ root: "any", serviceName: "worker" })).toEqual([ROOTLESS, ROOTED])
		expect(ids({ root: "any", excludedServiceNames: ["worker", "checkout"] })).toEqual([OLD])
		expect(CH.traceListRootOnlyFilters({ root: "any", serviceName: "worker" })).toEqual([])
		expect(CH.traceListRootOnlyFilters({ root: "missing", errorsOnly: true, spanName: "GET" })).toEqual([
			"spanName",
			"errorsOnly",
		])
	})

	test("the index page pages by offset without repeating a trace", () => {
		expect(ids({ root: "any", limit: 2 })).toEqual([OLD, BIG])
		expect(ids({ root: "any", limit: 2, offset: 2 })).toEqual([ROOTLESS, ROOTED])
		expect(ids({ root: "any", sortBy: "spanCount", limit: 1, offset: 1 })).toEqual([ROOTED])
	})

	test("the root facet counts every trace once, with unknown history apart", () => {
		const facet = (opts: CH.TraceRootFacetOpts) =>
			run(CH.compile(CH.traceRootFacetQuery(opts), { orgId: ORG, ...window }))
		expect(facet({})).toEqual([
			{ name: "stored", count: 2 },
			{ name: "missing", count: 1 },
			{ name: "unknown", count: 1 },
		])
		expect(facet({ serviceName: "worker" })).toEqual([
			{ name: "missing", count: 1 },
			{ name: "stored", count: 1 },
		])
	})

	// The bucket at the deploy: a row from before it (no measures) and one from after share a key.
	// Merged, the sum is an undercount and the root marker may be lost, so the trace stays unknown.
	test("a trace indexed across the deploy reads unknown before and after its rows merge", () => {
		const key = `OrgId = '${CUTOVER_ORG}' AND TraceId = '${CUTOVER}'`
		const at = (offsetMs: number) => `toDateTime64('${ts(AT_MS + offsetMs)}', 9)`
		const bucket = `toStartOfFiveMinutes(${at(300_000)})`
		db.exec(`ALTER TABLE trace_index DELETE WHERE ${key} SETTINGS mutations_sync = 2`)
		db.exec("SYSTEM STOP MERGES trace_index")
		db.exec(
			`INSERT INTO trace_index (OrgId, TraceId, ServiceName, Bucket, MinTimestamp, MaxTimestamp) VALUES ('${CUTOVER_ORG}', '${CUTOVER}', 'api', ${bucket}, ${at(300_000)}, ${at(300_000)})`,
		)
		db.exec(
			`INSERT INTO trace_index (OrgId, TraceId, ServiceName, Bucket, MinTimestamp, MaxTimestamp, SpanCount, HasRoot, AllSpansCounted) VALUES ('${CUTOVER_ORG}', '${CUTOVER}', 'api', ${bucket}, ${at(300_005)}, ${at(300_005)}, 1, 0, 1)`,
		)
		const stored = () =>
			rowsOf(
				db.query(
					`SELECT toUInt32(SpanCount) AS spans, HasRoot AS hasRoot, AllSpansCounted AS counted FROM trace_index WHERE ${key} ORDER BY counted FORMAT JSONEachRow`,
				),
			)
		const scope = { orgId: CUTOVER_ORG, ...window }
		const listed = (opts: CH.TraceListOpts) =>
			Arr.map(run(CH.compile(CH.traceListQuery(opts), scope)), (trace) => [
				trace.traceId,
				trace.rootless,
			])
		const reads = () => ({
			facet: run(CH.compile(CH.traceRootFacetQuery({}), scope)),
			missing: listed({ root: "missing" }),
			counted: listed({ minSpanCount: 1 }),
			bySpanCount: listed({ sortBy: "spanCount", root: "any" }),
			any: listed({ root: "any" }),
		})
		const unknown = {
			facet: [{ name: "unknown", count: 1 }],
			missing: [],
			counted: [],
			bySpanCount: [],
			// Listed in time order all the same, and its spans say it has a root.
			any: [[CUTOVER, 0]],
		}

		expect(stored()).toEqual([
			{ spans: 0, hasRoot: 0, counted: 0 },
			{ spans: 1, hasRoot: 0, counted: 1 },
		])
		expect(reads()).toEqual(unknown)

		db.exec("SYSTEM START MERGES trace_index")
		db.exec("OPTIMIZE TABLE trace_index FINAL")
		// One row now: the count and the root marker are wrong, and the marker says so.
		expect(stored()).toEqual([{ spans: 1, hasRoot: 0, counted: 0 }])
		expect(reads()).toEqual(unknown)
	})

	test("a window that holds none of the traces lists none", () => {
		const later = { startTime: seconds(AT_MS + 1_200_000), endTime: seconds(AT_MS + 1_800_000) }
		expect(run(CH.compile(CH.traceListQuery({ root: "any" }), { orgId: ORG, ...later }))).toEqual([])
		expect(run(CH.compile(CH.traceRootFacetQuery({}), { orgId: ORG, ...later }))).toEqual([])
	})

	test("span_links holds one row per link, without the empty one", () => {
		const rows = rowsOf(
			db.query(
				`SELECT LinkedTraceId AS linked, LinkedSpanId AS linkedSpan, SpanId AS spanId FROM span_links WHERE OrgId = '${ORG}' ORDER BY linked, spanId FORMAT JSONEachRow`,
			),
		)
		expect(rows).toEqual([
			{ linked: ROOTED, linkedSpan: ROOTED_CHILD, spanId: LINKER },
			{ linked: ROOTED, linkedSpan: ROOTED_ROOT, spanId: "c1a000000000d002" },
			{ linked: ROOTLESS, linkedSpan: "", spanId: LINKER },
		])
	})

	const client = (): WarehouseSqlClient => ({
		sql: (statement) =>
			Effect.sync(() => ({ data: rowsOf(db.query(normalizeSqlForClickHouseClient(statement.text))) })),
		insert: () => Effect.fail(new WarehouseDriverError({ reason: "config", message: "read-only test" })),
	})

	const onStore = <A, E>(read: Effect.Effect<A, E, WarehouseExecutor>) =>
		Effect.runPromise(
			read.pipe(
				Effect.provideService(
					WarehouseExecutor,
					makeWarehouseExecutor({
						createClient: () => Effect.succeed(client()),
						resolveRoute: () =>
							Effect.succeed({
								source: "managed" as const,
								config: {
									kind: "chdb" as const,
									url: "",
									username: "",
									password: "",
									database: "default",
								},
								clientCacheKey: "test",
							}),
					}).asExecutor({
						orgId: ORG,
						userId: Schema.decodeSync(UserId)("test"),
						authMode: "local" as const,
					}),
				),
			),
		)
	const linked = (input: LinkedFromInput) => onStore(linkedFrom(input))

	test("a page of trace ids reads its span counts and root state from the index alone", async () => {
		const measures = await onStore(
			traceIndexMeasures({ traceIds: [BIG, ROOTLESS, ROOTED, BIG, OLD, "absent"], timeRange: window }),
		)
		// OLD's index rows predate the measures: it is left out, not counted as 0 or as rootless.
		expect(measures).toEqual({
			[BIG]: { spanCount: 6, rootless: false },
			[ROOTLESS]: { spanCount: 2, rootless: true },
			[ROOTED]: { spanCount: 3, rootless: false },
		})
		expect(await onStore(traceIndexMeasures({ traceIds: [], timeRange: window }))).toEqual({})
		// Another tenant's rootless trace is not this org's to read.
		expect(
			await onStore(
				traceIndexMeasures({ traceIds: ["c1a000000000000000000000000000ee"], timeRange: window }),
			),
		).toEqual({})
	})

	test("linkedFrom returns the spans that link to a trace, newest first, for this org only", async () => {
		const result = await linked({ traceId: ROOTED })
		expect(result.truncated).toBe(false)
		expect(result.links).toEqual([
			{
				traceId: OLD,
				spanId: "c1a000000000d002",
				serviceName: "api",
				spanName: "work",
				spanKind: "Internal",
				timestamp: ts(AT_MS + 180_005),
				linkedSpanId: ROOTED_ROOT,
			},
			{
				traceId: BIG,
				spanId: LINKER,
				serviceName: "checkout",
				spanName: "work",
				spanKind: "Internal",
				timestamp: ts(AT_MS + 120_001),
				linkedSpanId: ROOTED_CHILD,
			},
		])
	})

	test("linkedFrom narrows to one span, a time range and a limit", async () => {
		const toChild = await linked({ traceId: ROOTED, spanId: ROOTED_CHILD })
		expect(Arr.map(toChild.links, (link) => link.spanId)).toEqual([LINKER])
		expect(toChild.spanId).toBe(ROOTED_CHILD)

		const capped = await linked({ traceId: ROOTED, limit: 1 })
		expect(Arr.map(capped.links, (link) => link.traceId)).toEqual([OLD])
		expect(capped.truncated).toBe(true)

		const early = await linked({
			traceId: ROOTED,
			timeRange: { startTime: seconds(AT_MS), endTime: seconds(AT_MS + 150_000) },
		})
		expect(Arr.map(early.links, (link) => link.traceId)).toEqual([BIG])
	})

	test("a link that names no span reads as a link to the trace", async () => {
		const result = await linked({ traceId: ROOTLESS })
		expect(Arr.map(result.links, (link) => [link.spanId, link.linkedSpanId])).toEqual([[LINKER, null]])
		expect((await linked({ traceId: BIG })).links).toEqual([])
	})

	test("a span adds at most 128 links", () => {
		const target = "c1a000000000000000000000000000f0"
		db.exec(
			`INSERT INTO traces (${COLUMNS}) VALUES ${row({
				traceId: "c1a000000000000000000000000000f1",
				spanId: "c1a000000000f001",
				parentSpanId: "",
				service: "fanin",
				offsetMs: 240_000,
				linksTraceId: Arr.makeBy(200, () => target),
				linksSpanId: Arr.makeBy(200, (index) => `c1a000000000${Str.padStart(4, "0")(String(index))}`),
			})}`,
		)
		const rows = rowsOf(
			db.query(
				`SELECT toUInt32(count()) AS links FROM span_links WHERE LinkedTraceId = '${target}' FORMAT JSONEachRow`,
			),
		)
		expect(rows).toEqual([{ links: 128 }])
	})

	// Two links of one span to the same target are two rows of `span_links` and one linking span.
	test("a span that links twice to the same target is listed once and leaves the limit alone", async () => {
		const target = "c1a000000000000000000000000000e0"
		const targetSpan = "c1a000000000e0aa"
		const twice = "c1a000000000e001"
		db.exec(
			`INSERT INTO traces (${COLUMNS}) VALUES ${row({
				traceId: "c1a000000000000000000000000000e1",
				spanId: twice,
				parentSpanId: "",
				service: "retry",
				offsetMs: 250_000,
				linksTraceId: [target, target, target],
				linksSpanId: [targetSpan, targetSpan, "c1a000000000e0bb"],
			})}, ${row({
				traceId: "c1a000000000000000000000000000e2",
				spanId: "c1a000000000e002",
				parentSpanId: "",
				service: "retry",
				offsetMs: 251_000,
				linksTraceId: [target],
				linksSpanId: [targetSpan],
			})}`,
		)
		const stored = rowsOf(
			db.query(
				`SELECT toUInt32(count()) AS links FROM span_links WHERE LinkedTraceId = '${target}' AND SpanId = '${twice}' FORMAT JSONEachRow`,
			),
		)
		expect(stored).toEqual([{ links: 3 }])

		const toSpan = await linked({ traceId: target, spanId: targetSpan, limit: 2 })
		expect(Arr.map(toSpan.links, (link) => link.spanId)).toEqual(["c1a000000000e002", twice])
		expect(toSpan.truncated).toBe(false)

		// To the trace: its three links are still one row, naming the lowest span id they point at.
		const toTrace = await linked({ traceId: target, limit: 2 })
		expect(Arr.map(toTrace.links, (link) => [link.spanId, link.linkedSpanId])).toEqual([
			["c1a000000000e002", targetSpan],
			[twice, targetSpan],
		])
		expect(toTrace.truncated).toBe(false)
	})
})
