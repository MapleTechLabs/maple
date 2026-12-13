// The error readers over an occurrence with no span, on a real ClickHouse engine: an exception
// recorded on a log stores '' for its span id (and its trace id without trace context). Rows are
// written straight into `error_events`, the shape a later view will produce, and each read is
// decoded by its own compiled row schema, so this proves rows and decoding, not SQL text.

import { floor } from "@maple/math"
import { afterAll, beforeAll, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as CH from "@maple/query-engine/ch"
import { CH as Compile, formatWarehouseDateTime } from "@maple/query-engine"
import { normalizeSqlForClickHouseClient } from "@maple/query-engine/execution"
import { OrgId } from "@maple/domain"
import { DateTime, Effect, Option, Order, Schema, Array as Arr, String as Str } from "effect"
import schemaSql from "@maple/local-server/schema/local-schema.sql" with { type: "text" }
import { Chdb } from "@maple/local-server/chdb"
import { decodeJsonEachRow } from "@maple/local-server/chdb-rows"
import { describeWithChdb } from "./libchdb-test-support"

const ORG = "org_errors_spanless"
/** Recent, so the 90-day TTL keeps every seed. */
const AT_MS = floor(DateTime.nowUnsafe().epochMilliseconds / 1000) * 1000 - 3_600_000
const TRACE = "0af7651916cd43dd8448eb211c80319c"
const SPAN = "b7ad6b7169203331"
const LOG_TRACE = "4bf92f3577b34da6a3ce929d0e0e4736"
/** Occurrences on a span and on logs share this one; the other has log occurrences only. */
const MIXED = "11640393269246331608"
const LOGS_ONLY = "11640393269246331609"

const ts = (ms: number) =>
	Str.slice(0, 19)(Str.replace("T", " ")(DateTime.formatIso(DateTime.makeUnsafe(ms))))

const params = {
	orgId: Schema.decodeSync(OrgId)(ORG),
	startTime: formatWarehouseDateTime(AT_MS - 3_600_000),
	endTime: formatWarehouseDateTime(AT_MS + 3_600_000),
}

const decodeWire = decodeJsonEachRow(Schema.Record(Schema.String, Schema.Unknown))

describeWithChdb("error readers over an occurrence with no span", () => {
	let root = ""
	let db: Chdb

	const insertOccurrence = (row: { fingerprint: string; atMs: number; traceId: string; spanId: string }) =>
		db.exec(
			`INSERT INTO error_events (OrgId, Timestamp, TraceId, SpanId, ParentSpanId, ServiceName, DeploymentEnv, ExceptionType, ExceptionMessage, ExceptionStacktrace, TopFrame, FingerprintHash, StatusMessage, Duration, ErrorLabel, ServiceVersion) VALUES ('${ORG}', '${ts(row.atMs)}', '${row.traceId}', '${row.spanId}', ${row.spanId === "" ? "'__unset__'" : "''"}, 'worker', 'production', 'JobTimeout', 'job 42 timed out', 'JobTimeout: job 42 timed out\\n    at run (src/jobs/run.ts:10:5)', 'run', ${row.fingerprint}, '', ${row.spanId === "" ? 0 : 2_000_000}, 'JobTimeout', '1.4.2')`,
		)

	/** The read as the warehouse client runs it, decoded by the query's own row schema. */
	const run = <A>(compiled: {
		readonly sql: string
		readonly decodeRows: (
			rows: ReadonlyArray<Record<string, unknown>>,
		) => Effect.Effect<ReadonlyArray<A>, unknown>
	}) =>
		Effect.runSync(
			compiled.decodeRows(decodeWire(db.query(normalizeSqlForClickHouseClient(compiled.sql)))),
		)

	const ids = (row: {
		readonly traceId: Option.Option<string>
		readonly spanId: Option.Option<string>
	}) => [Option.getOrNull(row.traceId), Option.getOrNull(row.spanId)]

	beforeAll(() => {
		root = mkdtempSync(join(tmpdir(), "maple-errors-spanless-"))
		db = Chdb.open({ dataDir: join(root, "data"), schemaSql })
		// The span the one traced occurrence was recorded on; status Ok, so no view adds a row.
		db.exec(
			`INSERT INTO traces (OrgId, Timestamp, TraceId, SpanId, ParentSpanId, ServiceName, SpanName, SpanKind, StatusCode, StatusMessage, Duration) VALUES ('${ORG}', '${ts(AT_MS)}', '${TRACE}', '${SPAN}', '', 'worker', 'jobs.run', 'Internal', 'Ok', 'job 42 timed out', 2000000)`,
		)
		insertOccurrence({ fingerprint: MIXED, atMs: AT_MS, traceId: TRACE, spanId: SPAN })
		insertOccurrence({ fingerprint: MIXED, atMs: AT_MS + 60_000, traceId: LOG_TRACE, spanId: "" })
		// The newest occurrence has neither id.
		insertOccurrence({ fingerprint: MIXED, atMs: AT_MS + 120_000, traceId: "", spanId: "" })
		insertOccurrence({ fingerprint: LOGS_ONLY, atMs: AT_MS, traceId: "", spanId: "" })
	})

	afterAll(() => {
		db.close()
		rmSync(root, { recursive: true, force: true })
	})

	test("issue samples decode an empty id as none, newest first", () => {
		const rows = run(
			Compile.compileUnsafe(CH.errorIssueSampleTracesQuery({ fingerprintHashes: [MIXED] }), params),
		)
		expect(Arr.map(rows, (row) => [...ids(row), row.durationMicros])).toEqual([
			[null, null, 0],
			[LOG_TRACE, null, 0],
			[TRACE, SPAN, 2000],
		])
	})

	test("grouping samples and newest occurrences decode for a fingerprint with no span", () => {
		const samples = run(
			Compile.compileUnsafe(
				CH.errorGroupingSamplesQuery({ fingerprintHashes: [MIXED, LOGS_ONLY] }),
				params,
			),
		)
		expect(
			Arr.map(
				Arr.sortWith(samples, (row) => row.fingerprintHash, Order.String),
				(row) => [row.fingerprintHash, ...ids(row), row.exceptionType],
			),
		).toEqual([
			[MIXED, null, null, "JobTimeout"],
			[LOGS_ONLY, null, null, "JobTimeout"],
		])
		const newest = run(
			Compile.compileUnsafe(
				CH.errorFingerprintOccurrencesQuery({ fingerprintHashes: [LOGS_ONLY] }),
				params,
			),
		)
		expect(Arr.map(newest, ids)).toEqual([[null, null]])
	})

	test("the summary counts occurrences with no span, and the read returns them", () => {
		const [summary] = run(
			Compile.compileUnsafe(CH.errorFingerprintSummaryQuery({ fingerprintHash: MIXED }), params),
		)
		expect([summary?.occurrences, summary?.spanlessCount]).toEqual([3, 2])
		const spanless = run(
			Compile.compileUnsafe(CH.errorDetailSpanlessOccurrencesQuery({ fingerprintHash: MIXED }), params),
		)
		expect(Arr.map(spanless, (row) => [Option.getOrNull(row.traceId), row.exceptionMessage])).toEqual([
			[null, "job 42 timed out"],
			[LOG_TRACE, "job 42 timed out"],
		])
	})

	test("an occurrence with no trace does not take a sampled trace's slot", () => {
		// Two slots, and the newest occurrence has no trace to join: the traced one still gets a slot.
		const traces = run(
			Compile.compileUnsafe(CH.errorDetailTracesQuery({ fingerprintHash: MIXED, limit: 2 }), params),
		)
		expect(Arr.map(traces, (row) => [row.traceId, row.errorSpanId, row.exceptionType])).toEqual([
			[TRACE, SPAN, "JobTimeout"],
		])
		// A fingerprint with no traced occurrence answers with no rows, not an error.
		expect(
			run(Compile.compileUnsafe(CH.errorDetailTracesQuery({ fingerprintHash: LOGS_ONLY }), params)),
		).toEqual([])
	})
})
