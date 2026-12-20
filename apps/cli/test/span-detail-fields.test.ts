// The span detail point read on a real ClickHouse engine: one row carries the span's links,
// scope, events and sampling, decoded the way the API, the agent read and Maple Local do.

import { afterAll, beforeAll, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as CH from "@maple/query-engine/ch"
import { compiledQueryOf, normalizeSqlForClickHouseClient } from "@maple/query-engine/execution"
import { parseSpanDetailFields } from "@maple/query-engine"
import { OrgId } from "@maple/domain"
import { DateTime, Effect, Option, Schema, Array as Arr, Record as Rec, String as Str } from "effect"
import schemaSql from "@maple/local-server/schema/local-schema.sql" with { type: "text" }
import { Chdb } from "@maple/local-server/chdb"
import { decodeJsonEachRow } from "@maple/local-server/chdb-rows"
import { describeWithChdb } from "./libchdb-test-support"

const ORG = Schema.decodeSync(OrgId)("org_span_detail_fields")
const TRACE = "7f3a4b5c6d7e8f901234567890abcdef"
const SPAN = "c1c1c1c1c1c1c1c1"
const LINKED_TRACE = "0af7651916cd43dd8448eb211c80319c"
/** An hour ago on the second: recent, so the table's TTL keeps it. */
const AT_MS = Math.floor(DateTime.toEpochMillis(DateTime.nowUnsafe()) / 1000) * 1000 - 3_600_000

const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms))
/** `YYYY-MM-DD HH:MM:SS.mmm`, UTC. */
const ts = (ms: number) => Str.slice(0, 23)(Str.replace("T", " ")(iso(ms)))
const seconds = (ms: number) => Str.slice(0, 19)(ts(ms))

const map = (entries: Readonly<Record<string, string>>) =>
	`map(${Arr.join(
		Arr.map(Rec.toEntries(entries), ([key, value]) => `'${key}', '${value}'`),
		", ",
	)})`

const rowsOf = decodeJsonEachRow(Schema.Record(Schema.String, Schema.Unknown))

describeWithChdb("span detail fields", () => {
	let root = ""
	let db: Chdb

	/** Run a compiled query and decode its rows through the query's own row schema. */
	const run = <Row>(compiled: CH.CompiledQueryInput<Row>) => {
		const query = compiledQueryOf(compiled)
		return Effect.runSync(query.decodeRows(rowsOf(db.query(normalizeSqlForClickHouseClient(query.sql)))))
	}

	beforeAll(() => {
		root = mkdtempSync(join(tmpdir(), "maple-span-detail-fields-"))
		db = Chdb.open({ dataDir: join(root, "data"), schemaSql })
		db.exec(
			`INSERT INTO traces (OrgId, Timestamp, TraceId, SpanId, ParentSpanId, TraceState, SpanName, SpanKind, ServiceName, ResourceSchemaUrl, ResourceAttributes, ScopeSchemaUrl, ScopeName, ScopeVersion, ScopeAttributes, Duration, StatusCode, SpanAttributes, EventsTimestamp, EventsName, EventsAttributes, LinksTraceId, LinksSpanId, LinksTraceState, LinksAttributes) VALUES ('${ORG}', '${ts(AT_MS)}', '${TRACE}', '${SPAN}', '', 'vendor=1', 'process batch', 'Consumer', 'worker', 'https://opentelemetry.io/schemas/1.27.0', ${map({ "service.name": "worker" })}, 'https://opentelemetry.io/schemas/1.26.0', '@maple/queue', '1.2.0', ${map({ "scope.kind": "consumer" })}, 250000000, 'Error', ${map({ SampleRate: "4", "messaging.system": "sqs" })}, ['${ts(AT_MS + 200)}', '${ts(AT_MS + 50)}'], ['exception', 'batch.received'], [${map({ "exception.type": "TypeError" })}, ${map({ "batch.size": "2" })}], ['${LINKED_TRACE}', '${TRACE}'], ['a1a1a1a1a1a1a1a1', 'b2b2b2b2b2b2b2b2'], ['vendor=2', ''], [${map({ "messaging.message.id": "m-1" })}, map()])`,
		)
		// Three more spans of the same trace, so the count read has something to count.
		db.exec(
			`INSERT INTO traces (OrgId, Timestamp, TraceId, SpanId, ParentSpanId, SpanName, SpanKind, ServiceName, Duration) VALUES ${Arr.join(
				Arr.map(
					["d1d1d1d1d1d1d1d1", "d2d2d2d2d2d2d2d2", "d3d3d3d3d3d3d3d3"],
					(id, index) =>
						`('${ORG}', '${ts(AT_MS + 10 * (index + 1))}', '${TRACE}', '${id}', '${SPAN}', 'step', 'Internal', 'worker', 1000000)`,
				),
				", ",
			)}`,
		)
	})

	afterAll(() => {
		db.close()
		rmSync(root, { recursive: true, force: true })
	})

	test("one point read returns the span's links, scope, events and sampling", () => {
		{
			const [row] = run(
				CH.compile(CH.spanDetailQuery({ traceId: TRACE, spanId: SPAN, narrowByTime: true }), {
					orgId: ORG,
					startTime: seconds(AT_MS - 60_000),
					endTime: seconds(AT_MS + 60_000),
				}),
			)
			expect(row).toBeDefined()
			const detail = parseSpanDetailFields(Option.getOrThrow(Option.fromNullishOr(row)))
			expect(detail.links).toEqual([
				{
					traceId: LINKED_TRACE,
					spanId: "a1a1a1a1a1a1a1a1",
					traceState: "vendor=2",
					attributes: { "messaging.message.id": "m-1" },
				},
				{ traceId: TRACE, spanId: "b2b2b2b2b2b2b2b2", traceState: "", attributes: {} },
			])
			expect(detail.scope).toEqual({
				name: "@maple/queue",
				version: "1.2.0",
				schemaUrl: "https://opentelemetry.io/schemas/1.26.0",
				attributes: { "scope.kind": "consumer" },
			})
			// Sorted by time, not stored order.
			expect(detail.events).toEqual([
				{
					name: "batch.received",
					timestamp: iso(AT_MS + 50),
					offsetMs: 50,
					attributes: { "batch.size": "2" },
				},
				{
					name: "exception",
					timestamp: iso(AT_MS + 200),
					offsetMs: 200,
					attributes: { "exception.type": "TypeError" },
				},
			])
			expect(detail.traceState).toBe("vendor=1")
			expect(detail.sampleRate).toBe(4)
			expect(detail.resourceSchemaUrl).toBe("https://opentelemetry.io/schemas/1.27.0")
		}
		{
			// a span with no links, scope or events decodes as empty
			const [row] = run(
				CH.compile(CH.spanDetailQuery({ traceId: TRACE, spanId: "d1d1d1d1d1d1d1d1" }), {
					orgId: ORG,
				}),
			)
			const detail = parseSpanDetailFields(Option.getOrThrow(Option.fromNullishOr(row)))
			expect(detail.links).toEqual([])
			expect(detail.events).toEqual([])
			expect(detail.scope).toEqual({ name: "", version: "", schemaUrl: "", attributes: {} })
			expect(detail.sampleRate).toBe(1)
		}
		{
			// the count read sees every span of the trace, past any hierarchy cap
			const window = {
				orgId: ORG,
				startTime: seconds(AT_MS - 60_000),
				endTime: seconds(AT_MS + 60_000),
			}
			expect(
				run(CH.compile(CH.traceSpanCountQuery({ traceId: TRACE, narrowByTime: true }), window)),
			).toEqual([{ spanCount: 4 }])
			expect(run(CH.compile(CH.traceSpanCountQuery({ traceId: TRACE }), { orgId: ORG }))).toEqual([
				{ spanCount: 4 },
			])
			// The hierarchy read and the count agree on a trace below the cap.
			expect(run(CH.compile(CH.spanHierarchyQuery({ traceId: TRACE }), { orgId: ORG }))).toHaveLength(4)
		}
	})
})
