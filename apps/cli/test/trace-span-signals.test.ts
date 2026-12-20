// `inspectTrace` (the MCP inspect_trace tool) on a real ClickHouse engine: the per-span signals
// read counts events, clips the first exception and carries the sampling weight, and a trace
// with no stored root comes back as marked orphans.

import { afterAll, beforeAll, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Array as Arr, DateTime, Effect, Record as Rec, Schema, String as Str } from "effect"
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
import { inspectTrace, WarehouseExecutor, type SpanNode } from "@maple/query-engine/observability"
import { describeWithChdb } from "./libchdb-test-support"

const ORG = Schema.decodeSync(OrgId)("org_trace_span_signals")
const OTHER_ORG = "org_trace_span_signals_other"
/** No stored root, every span sampled 1 in 4. */
const ROOTLESS_TRACE = "51a9a1000000000000000000000000aa"
/** A stored root, one span sampled by its `tracestate` threshold. */
const ROOTED_TRACE = "51a9a1000000000000000000000000bb"
const MISSING_ROOT = "51a9a100000000ff"
const BATCH_SPAN = "51a9a10000000002"
/** An hour ago on the second: recent, so the table's TTL keeps it. */
const AT_MS = Math.floor(DateTime.nowUnsafe().epochMilliseconds / 1000) * 1000 - 3_600_000

/** `YYYY-MM-DD HH:MM:SS.mmm`, UTC. */
const ts = (ms: number) =>
	Str.slice(0, 23)(Str.replace("T", " ")(DateTime.formatIso(DateTime.makeUnsafe(ms))))
const seconds = (ms: number) => Str.slice(0, 19)(ts(ms))
const window = { startTime: seconds(AT_MS - 60_000), endTime: seconds(AT_MS + 60_000) }

const quote = (value: string) => `'${Str.replace(/[\\']/g, "\\$&")(value)}'`
const map = (entries: Readonly<Record<string, string>>) =>
	`map(${Arr.join(
		Arr.map(Rec.toEntries(entries), ([key, value]) => `${quote(key)}, ${quote(value)}`),
		", ",
	)})`
const strings = (values: ReadonlyArray<string>) => `[${Arr.join(Arr.map(values, quote), ", ")}]`

interface SeedEvent {
	readonly name: string
	readonly attributes?: Readonly<Record<string, string>>
}

interface SeedSpan {
	readonly orgId?: string
	readonly traceId: string
	readonly spanId: string
	readonly parentSpanId: string
	readonly name: string
	readonly service: string
	readonly offsetMs: number
	readonly traceState?: string
	readonly attributes?: Readonly<Record<string, string>>
	readonly events?: ReadonlyArray<SeedEvent>
}

const COLUMNS =
	"OrgId, Timestamp, TraceId, SpanId, ParentSpanId, TraceState, SpanName, SpanKind, ServiceName, Duration, StatusCode, SpanAttributes, EventsTimestamp, EventsName, EventsAttributes"

const row = (span: SeedSpan) => {
	const events = span.events ?? []
	const at = AT_MS + span.offsetMs
	return `(${quote(span.orgId ?? ORG)}, ${quote(ts(at))}, ${quote(span.traceId)}, ${quote(span.spanId)}, ${quote(span.parentSpanId)}, ${quote(span.traceState ?? "")}, ${quote(span.name)}, 'Internal', ${quote(span.service)}, 20000000, 'Ok', ${map(span.attributes ?? {})}, ${strings(Arr.map(events, (_, index) => ts(at + index + 1)))}, ${strings(Arr.map(events, (event) => event.name))}, [${Arr.join(
		Arr.map(events, (event) => map(event.attributes ?? {})),
		", ",
	)}])`
}

const LONG_MESSAGE = Str.repeat(40)("visibility timeout ")
const LONG_NAME = Str.repeat(50)("long.")
const SAMPLED = { SampleRate: "4" }

const SPANS: ReadonlyArray<SeedSpan> = [
	{
		traceId: ROOTLESS_TRACE,
		spanId: "51a9a10000000001",
		parentSpanId: MISSING_ROOT,
		name: "charge card",
		service: "billing",
		offsetMs: 0,
		attributes: SAMPLED,
	},
	{
		traceId: ROOTLESS_TRACE,
		spanId: BATCH_SPAN,
		parentSpanId: MISSING_ROOT,
		name: "process batch",
		service: "worker",
		offsetMs: 10,
		attributes: SAMPLED,
		events: [
			{ name: "batch.received", attributes: { "batch.size": "2" } },
			...Arr.makeBy(8, (index) => ({ name: `retry.${index}` })),
			{
				name: "exception",
				attributes: { "exception.type": "TimeoutError", "exception.message": LONG_MESSAGE },
			},
			{ name: "exception", attributes: { "exception.type": "SecondError" } },
		],
	},
	{
		traceId: ROOTLESS_TRACE,
		spanId: "51a9a10000000003",
		parentSpanId: BATCH_SPAN,
		name: "store receipt",
		service: "worker",
		offsetMs: 20,
		attributes: SAMPLED,
	},
	{
		traceId: ROOTED_TRACE,
		spanId: "51b9b10000000001",
		parentSpanId: "",
		name: "GET /orders",
		service: "api",
		offsetMs: 0,
		events: [{ name: "cache.miss" }],
	},
	{
		traceId: ROOTED_TRACE,
		spanId: "51b9b10000000002",
		parentSpanId: "51b9b10000000001",
		name: "select orders",
		service: "api",
		offsetMs: 5,
		// A W3C threshold of half the id space: kept 1 in 2.
		traceState: "ot=th:8",
	},
	{
		traceId: ROOTED_TRACE,
		spanId: "51b9b10000000003",
		parentSpanId: "51b9b10000000001",
		name: "render",
		service: "api",
		offsetMs: 8,
		events: [{ name: LONG_NAME }],
	},
	// Neither events nor a weight: the signals read has no row for it.
	{
		traceId: ROOTED_TRACE,
		spanId: "51b9b10000000004",
		parentSpanId: "51b9b10000000001",
		name: "flush",
		service: "api",
		offsetMs: 9,
	},
	// Another tenant's span in the same trace id: never counted.
	{
		orgId: OTHER_ORG,
		traceId: ROOTED_TRACE,
		spanId: "51b9b100000000ee",
		parentSpanId: "",
		name: "other tenant",
		service: "api",
		offsetMs: 1,
		events: [{ name: "exception", attributes: { "exception.type": "Leak" } }],
	},
]

const rowsOf = decodeJsonEachRow(Schema.Record(Schema.String, Schema.Unknown))

describeWithChdb("trace span signals on chDB", () => {
	let root = ""
	let db: Chdb

	beforeAll(() => {
		root = mkdtempSync(join(tmpdir(), "maple-trace-span-signals-"))
		db = Chdb.open({ dataDir: join(root, "data"), schemaSql })
		db.exec(`INSERT INTO traces (${COLUMNS}) VALUES ${Arr.join(Arr.map(SPANS, row), ", ")}`)
	})

	afterAll(() => {
		db.close()
		rmSync(root, { recursive: true, force: true })
	})

	const signals = (traceId: string, orgId: OrgId = ORG) => {
		const query = compiledQueryOf(
			CH.compile(CH.traceSpanSignalsQuery({ traceId, narrowByTime: true }), { orgId, ...window }),
		)
		return Effect.runSync(query.decodeRows(rowsOf(db.query(normalizeSqlForClickHouseClient(query.sql)))))
	}

	const client = (): WarehouseSqlClient => ({
		sql: (statement) =>
			Effect.sync(() => ({ data: rowsOf(db.query(normalizeSqlForClickHouseClient(statement.text))) })),
		insert: () => Effect.fail(new WarehouseDriverError({ reason: "config", message: "read-only test" })),
	})

	const inspect = (traceId: string) =>
		Effect.runPromise(
			inspectTrace(traceId, { timeRange: window }).pipe(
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

	test("one row per span with events or a weight: counts, first names, first exception clipped", () => {
		{
			const rows = signals(ROOTLESS_TRACE)
			// Every span of this trace is sampled, so each has a row; only one has events.
			expect(Arr.map(rows, (r) => [r.spanId, r.sampleRate, r.eventCount, r.exceptionCount])).toEqual([
				["51a9a10000000001", 4, 0, 0],
				[BATCH_SPAN, 4, 11, 2],
				["51a9a10000000003", 4, 0, 0],
			])
			const batch = rows[1]
			// Eight names of eleven, in stored order.
			expect(batch?.eventNames).toBe(
				JSON.stringify(["batch.received", ...Arr.makeBy(7, (index) => `retry.${index}`)]),
			)
			// The first exception's own attributes, not the second's, cut at the clip.
			expect(batch?.exceptionType).toBe("TimeoutError")
			expect(batch?.exceptionMessage).toBe(Str.slice(0, CH.TRACE_SIGNALS_EXCEPTION_CHARS)(LONG_MESSAGE))
			expect(rows[0]?.exceptionType).toBe("")
		}
		{
			// no row for a quiet span, a threshold weighs 1 in 2, a long event name is cut in the engine
			const rows = signals(ROOTED_TRACE)
			expect(Arr.map(rows, (r) => [r.spanId, r.sampleRate, r.eventCount])).toEqual([
				["51b9b10000000001", 1, 1],
				["51b9b10000000002", 2, 0],
				["51b9b10000000003", 1, 1],
			])
			expect(rows[2]?.eventNames).toBe(
				JSON.stringify([Str.slice(0, CH.TRACE_SIGNALS_EVENT_NAME_CHARS)(LONG_NAME)]),
			)
		}
		{
			// another tenant reads only its own span of the trace id
			const other = signals(ROOTED_TRACE, Schema.decodeSync(OrgId)(OTHER_ORG))
			expect(Arr.map(other, (r) => [r.spanId, r.exceptionType])).toEqual([["51b9b100000000ee", "Leak"]])
			expect(Arr.some(signals(ROOTED_TRACE), (r) => r.exceptionType === "Leak")).toBe(false)
		}
	})

	const flat = (spans: ReadonlyArray<SpanNode>): ReadonlyArray<SpanNode> =>
		Arr.flatMap(spans, (span) => [span, ...flat(span.children)])

	test("inspectTrace marks the orphans of a rootless trace, with events and weights attached", async () => {
		{
			const result = await inspect(ROOTLESS_TRACE)
			expect(result.spanCount).toBe(3)
			expect(result.truncated).toBe(false)
			expect(result.signalsRead).toBe(true)
			expect(Arr.map(result.spans, (s) => [s.spanName, s.orphan, s.parentSpanId])).toEqual([
				["charge card", true, MISSING_ROOT],
				["process batch", true, MISSING_ROOT],
			])
			const batch = result.spans[1]
			expect(batch?.events).toEqual({
				count: 11,
				names: ["batch.received", ...Arr.makeBy(7, (index) => `retry.${index}`)],
				exceptionCount: 2,
				exception: {
					type: "TimeoutError",
					message: Str.slice(0, CH.TRACE_SIGNALS_EXCEPTION_CHARS)(LONG_MESSAGE),
				},
			})
			// The child of a stored span is not an orphan, and carries its own weight.
			expect(batch?.children[0]?.orphan).toBeUndefined()
			expect(Arr.map(flat(result.spans), (s) => s.sampleRate)).toEqual([4, 4, 4])
		}
		{
			// inspectTrace leaves a rooted trace unmarked and weighs only the sampled span
			const result = await inspect(ROOTED_TRACE)
			expect(result.spans).toHaveLength(1)
			expect(Arr.some(flat(result.spans), (s) => s.orphan === true)).toBe(false)
			expect(result.spans[0]?.events).toEqual({ count: 1, names: ["cache.miss"], exceptionCount: 0 })
			expect(Arr.map(flat(result.spans), (s) => [s.spanName, s.sampleRate, s.events?.count])).toEqual([
				["GET /orders", undefined, 1],
				["select orders", 2, undefined],
				["render", undefined, 1],
				["flush", undefined, undefined],
			])
		}
	})
})
