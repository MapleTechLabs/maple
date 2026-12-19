// Local schema v77 (ClickHouse migration 0085) on a real ClickHouse engine: the v76 -> v77 step,
// what the Local encoder then stores, and the query engine's detail reads and event name filter.

import { afterAll, beforeAll, expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as CH from "@maple/query-engine/ch"
import { compiledQueryOf, normalizeSqlForClickHouseClient } from "@maple/query-engine/execution"
import {
	isMissingLogFidelityColumns,
	isMissingSpanFidelityColumns,
	parseSpanDetailFields,
} from "@maple/query-engine"
import { OrgId } from "@maple/domain"
import { WarehouseSchemaDriftError } from "@maple/domain/http/warehouse-errors"
import { DateTime, Effect, Option, Schema, Array as Arr, Record as Rec, String as Str } from "effect"
import { Chdb } from "@maple/local-server/chdb"
import { decodeJsonEachRow } from "@maple/local-server/chdb-rows"
import { buildInsertSql } from "@maple/local-server/inserts"
import { localSchemaSnapshot } from "@maple/local-server/local-schema-history"
import { encodeLogs, encodeTraces } from "@maple/local-server/otlp/encode"
import { describeWithChdb } from "./libchdb-test-support"
import { migrationStep, openStore } from "./local-store-step-test-support"

const ORG = Schema.decodeSync(OrgId)("local")
const STEP_ID = "local-0076-to-0077-span-log-fidelity"
const TRACE = "7f3a4b5c6d7e8f901234567890abcdef"
const OLD_SPAN = "a0a0a0a0a0a0a0a0"
const TRUNCATED_SPAN = "b1b1b1b1b1b1b1b1"
const WHOLE_SPAN = "c2c2c2c2c2c2c2c2"
/** An hour ago on the second: recent, so the tables' TTL keeps it. */
const AT_MS = Math.floor(DateTime.toEpochMillis(DateTime.nowUnsafe()) / 1000) * 1000 - 3_600_000
const EVENT_MS = AT_MS + 1_000
const OBSERVED_MS = AT_MS + 2_000
const RECEIVED_MS = AT_MS + 3_000

/** `YYYY-MM-DD HH:MM:SS.mmm`, UTC. */
const ts = (ms: number) =>
	Str.slice(0, 23)(Str.replace("T", " ")(DateTime.formatIso(DateTime.makeUnsafe(ms))))
const seconds = (ms: number) => Str.slice(0, 19)(ts(ms))
/** The same instant as ClickHouse prints a `DateTime64(9)`. */
const nanoText = (ms: number) => `${ts(ms)}000000`
const unixNano = (ms: number) => `${ms}000000`
const base64 = (hex: string) => Buffer.from(hex, "hex").toString("base64")
const str = (key: string, value: string) => ({ key, value: { stringValue: value } })

const window = { orgId: ORG, startTime: seconds(AT_MS - 60_000), endTime: seconds(AT_MS + 60_000) }

const rowsOf = decodeJsonEachRow(Schema.Record(Schema.String, Schema.Unknown))

/** Run a compiled query and decode its rows through the query's own row schema. */
const run = <Row>(db: Chdb, compiled: CH.CompiledQueryInput<Row>) => {
	const query = compiledQueryOf(compiled)
	return Effect.runSync(query.decodeRows(rowsOf(db.query(normalizeSqlForClickHouseClient(query.sql)))))
}

/** What the engine says when `read` fails, as the warehouse layer reports a schema drift. */
const driftOf = <A>(read: () => A) =>
	new WarehouseSchemaDriftError({
		message: Effect.runSync(Effect.flip(Effect.try({ try: read, catch: (error) => String(error) }))),
		pipeName: "spanLogFidelity",
	})

const spanFidelity = (db: Chdb, spanId: string, fidelity: boolean) => {
	const [row] = run(
		db,
		CH.compile(CH.spanDetailQuery({ traceId: TRACE, spanId, fidelity }), { orgId: ORG }),
	)
	const detail = parseSpanDetailFields(Option.getOrThrow(Option.fromNullishOr(row)))
	return [detail.flags, detail.droppedAttributesCount, detail.droppedEventsCount, detail.droppedLinksCount]
}

const logDetail = (db: Chdb, atMs: number, serviceName: string, fidelity: boolean) => {
	const [row] = run(
		db,
		CH.compile(CH.getLogByKeyQuery({ serviceName, fidelity }), { ...window, timestamp: ts(atMs) }),
	)
	const found = Option.getOrThrow(Option.fromNullishOr(row))
	return {
		body: found.body,
		exactTimestamp: found.exactTimestamp,
		observedTimestamp: found.observedTimestamp,
		eventName: found.eventName,
		droppedAttributesCount: found.droppedAttributesCount,
	}
}

const insertOldSpan = (db: Chdb) =>
	db.exec(
		`INSERT INTO traces (OrgId, Timestamp, TraceId, SpanId, SpanName, SpanKind, ServiceName, Duration) VALUES ('${ORG}', '${ts(AT_MS)}', '${TRACE}', '${OLD_SPAN}', 'before the columns', 'Server', 'api', 1000000)`,
	)

/** Two records a v76 store holds: an event (the name is in the attribute) and an ordinary log. */
const insertOldLogs = (db: Chdb) =>
	db.exec(
		`INSERT INTO logs (OrgId, Timestamp, TimestampTime, ServiceName, SeverityText, SeverityNumber, Body, LogAttributes) VALUES ('${ORG}', '${ts(AT_MS)}', '${seconds(AT_MS)}', 'old-event', 'INFO', 9, 'old event', map('event.name', 'checkout.failed')), ('${ORG}', '${ts(AT_MS + 100)}', '${seconds(AT_MS)}', 'old-plain', 'INFO', 9, 'old plain', map())`,
	)

/** A span whose SDK reported no flags and nothing dropped. */
const span = (spanId: string) => ({
	traceId: base64(TRACE),
	spanId: base64(spanId),
	name: "after the columns",
	kind: 2,
	startTimeUnixNano: unixNano(AT_MS + 200),
	endTimeUnixNano: unixNano(AT_MS + 300),
})

const tracesRequest = () => ({
	resourceSpans: [
		{
			resource: { attributes: [str("service.name", "api")] },
			scopeSpans: [
				{
					spans: [
						// Sampled, parent known to be remote, cut at the SDK's limits.
						{
							...span(TRUNCATED_SPAN),
							flags: 0x301,
							droppedAttributesCount: 3,
							droppedEventsCount: 2,
							droppedLinksCount: 1,
						},
						span(WHOLE_SPAN),
					],
				},
			],
		},
	],
})

const logsRequest = () => ({
	resourceLogs: [
		{
			resource: { attributes: [str("service.name", "new-event")] },
			scopeLogs: [
				{
					logRecords: [
						{
							timeUnixNano: unixNano(EVENT_MS),
							observedTimeUnixNano: unixNano(OBSERVED_MS),
							severityNumber: 9,
							body: { stringValue: "new event" },
							eventName: "cart.add",
							droppedAttributesCount: 4,
						},
					],
				},
			],
		},
		{
			resource: { attributes: [str("service.name", "no-time")] },
			// Neither time: the gateway is the first to observe it.
			scopeLogs: [{ logRecords: [{ severityNumber: 9, body: { stringValue: "no time" } }] }],
		},
	],
})

/** A batch as a writer from before the columns sends it: none of the keys this schema added. */
const withoutKeys = (ndjson: string, keys: ReadonlyArray<string>) =>
	Arr.join(
		Arr.map(Str.split("\n")(ndjson), (line) =>
			JSON.stringify(Rec.filter(JSON.parse(line), (_value, key) => !keys.includes(key))),
		),
		"\n",
	)

describeWithChdb("v76 -> v77 span and log fidelity columns", () => {
	let root = ""
	let targetDataDir = ""
	const v77 = { schemaSql: localSchemaSnapshot(77).sql, bootstrapSchema: false }

	beforeAll(async () => {
		root = await mkdtemp(join(tmpdir(), "maple-span-log-fidelity-"))
		const sourceDataDir = join(root, "source", "data")
		targetDataDir = join(root, "target", "data")
		const db = Chdb.open({ dataDir: sourceDataDir, schemaSql: localSchemaSnapshot(76).sql })
		insertOldSpan(db)
		insertOldLogs(db)
		db.close()
		const nowMs = DateTime.toEpochMillis(DateTime.nowUnsafe())
		const { migration, context } = migrationStep(STEP_ID, sourceDataDir, targetDataDir, nowMs)
		const state = await Effect.runPromise(migration.preflight(context))
		await Effect.runPromise(migration.prepareTarget(context, state))
		const progress = await Effect.runPromise(migration.apply(context, state, undefined))
		await Effect.runPromise(migration.verify(context, state, progress))
		// The migrated store then ingests as Maple Local does: encoder rows through the insert mapping.
		await openStore(
			targetDataDir,
			(migrated) => {
				const batches = [
					...encodeTraces(tracesRequest()),
					...encodeLogs(logsRequest(), unixNano(RECEIVED_MS)),
				]
				for (const batch of batches) migrated.exec(buildInsertSql(batch.datasource, batch.ndjson))
			},
			v77,
		)
	}, 120_000)

	afterAll(async () => {
		if (root) await rm(root, { recursive: true, force: true })
	})

	test("rows stored before the columns are kept, and read unknown", async () => {
		{
			const stored = await openStore(
				targetDataDir,
				(db) => ({
					spans: rowsOf(
						db.query(
							`SELECT SpanId AS spanId, isNull(Flags) AND isNull(DroppedAttributesCount) AND isNull(DroppedEventsCount) AND isNull(DroppedLinksCount) AS unknown FROM traces WHERE OrgId = '${ORG}' AND SpanId = '${OLD_SPAN}'`,
						),
					),
					logs: rowsOf(
						db.query(
							`SELECT Body AS body, EventName AS eventName, isNull(ObservedTimestamp) AND isNull(DroppedAttributesCount) AS unknown FROM logs WHERE OrgId = '${ORG}' AND startsWith(ServiceName, 'old-') ORDER BY body`,
						),
					),
				}),
				v77,
			)
			expect(stored.spans).toEqual([{ spanId: OLD_SPAN, unknown: 1 }])
			// The event name was never written to a column: it is computed from the attribute the row holds.
			expect(stored.logs).toEqual([
				{ body: "old event", eventName: "checkout.failed", unknown: 1 },
				{ body: "old plain", eventName: "", unknown: 1 },
			])
		}
		{
			// the span detail read returns the flags and dropped counts the encoder stored
			const read = await openStore(
				targetDataDir,
				(db) => ({
					truncated: spanFidelity(db, TRUNCATED_SPAN, true),
					whole: spanFidelity(db, WHOLE_SPAN, true),
					old: spanFidelity(db, OLD_SPAN, true),
					notAsked: spanFidelity(db, TRUNCATED_SPAN, false),
				}),
				v77,
			)
			expect(read.truncated).toEqual([0x301, 3, 2, 1])
			// A span that dropped nothing says 0; only a row from before the columns is unknown.
			expect(read.whole).toEqual([0, 0, 0, 0])
			expect(read.old).toEqual([null, null, null, null])
			expect(read.notAsked).toEqual([null, null, null, null])
		}
		{
			// the log detail read returns the observed time, event name and dropped count
			const read = await openStore(
				targetDataDir,
				(db) => ({
					event: logDetail(db, EVENT_MS, "new-event", true),
					noTime: logDetail(db, RECEIVED_MS, "no-time", true),
					old: logDetail(db, AT_MS, "old-event", true),
					notAsked: logDetail(db, EVENT_MS, "new-event", false),
				}),
				v77,
			)
			expect(read.event).toEqual({
				body: "new event",
				exactTimestamp: nanoText(EVENT_MS),
				observedTimestamp: nanoText(OBSERVED_MS),
				eventName: "cart.add",
				droppedAttributesCount: 4,
			})
			// No time of its own and none observed: stored at the receive time, not in 1970.
			expect(read.noTime).toEqual({
				body: "no time",
				exactTimestamp: nanoText(RECEIVED_MS),
				observedTimestamp: nanoText(RECEIVED_MS),
				eventName: "",
				droppedAttributesCount: 0,
			})
			expect(read.old).toEqual({
				body: "old event",
				exactTimestamp: nanoText(AT_MS),
				observedTimestamp: null,
				eventName: "checkout.failed",
				droppedAttributesCount: null,
			})
			// The read a warehouse without the columns answers: the same name, from the attribute.
			expect(read.notAsked).toEqual({
				...read.event,
				observedTimestamp: null,
				droppedAttributesCount: null,
			})
		}
		{
			// the event name filter finds the same records from the column and from the attribute
			const eventNames = ["checkout.failed", "cart.add"]
			const found = await openStore(
				targetDataDir,
				(db) => {
					const bodies = (eventNameSource: "column" | "attribute") =>
						Arr.map(
							run(db, CH.compile(CH.logsListQuery({ eventNames, eventNameSource }), window)),
							(row) => row.body,
						).sort()
					const total = (eventNameSource: "column" | "attribute") =>
						run(db, CH.compile(CH.logsCountQuery({ eventNames, eventNameSource }), window))
					return {
						column: bodies("column"),
						attribute: bodies("attribute"),
						columnTotal: total("column"),
						attributeTotal: total("attribute"),
						all: run(db, CH.compile(CH.logsCountQuery({}), window)),
					}
				},
				v77,
			)
			expect(found.column).toEqual(["new event", "old event"])
			expect(found.attribute).toEqual(found.column)
			expect(found.columnTotal).toEqual([{ total: 2 }])
			expect(found.attributeTotal).toEqual([{ total: 2 }])
			expect(found.all).toEqual([{ total: 4 }])
		}
	})

	test("a writer that sends none of the new keys still inserts, and its rows read unknown", async () => {
		const stored = await openStore(
			targetDataDir,
			(db) => {
				const [traces] = encodeTraces({
					resourceSpans: [
						{
							resource: { attributes: [str("service.name", "api")] },
							scopeSpans: [{ spans: [span("d3d3d3d3d3d3d3d3")] }],
						},
					],
				})
				const [logs] = encodeLogs({
					resourceLogs: [
						{
							resource: { attributes: [str("service.name", "old-writer")] },
							scopeLogs: [
								{
									logRecords: [
										{
											timeUnixNano: unixNano(AT_MS + 500),
											body: { stringValue: "old writer" },
											eventName: "page.view",
										},
									],
								},
							],
						},
					],
				})
				db.exec(
					buildInsertSql(
						"traces",
						withoutKeys(traces?.ndjson ?? "", [
							"flags",
							"dropped_attributes_count",
							"dropped_events_count",
							"dropped_links_count",
						]),
					),
				)
				db.exec(
					buildInsertSql(
						"logs",
						withoutKeys(logs?.ndjson ?? "", ["observed_timestamp", "dropped_attributes_count"]),
					),
				)
				return {
					span: spanFidelity(db, "d3d3d3d3d3d3d3d3", true),
					log: logDetail(db, AT_MS + 500, "old-writer", true),
				}
			},
			v77,
		)
		expect(stored.span).toEqual([null, null, null, null])
		expect(stored.log).toEqual({
			body: "old writer",
			exactTimestamp: nanoText(AT_MS + 500),
			observedTimestamp: null,
			eventName: "page.view",
			droppedAttributesCount: null,
		})
	})
})

describeWithChdb("a store below v77", () => {
	let root = ""
	let db: Chdb

	beforeAll(async () => {
		root = await mkdtemp(join(tmpdir(), "maple-span-log-fidelity-v76-"))
		db = Chdb.open({ dataDir: join(root, "data"), schemaSql: localSchemaSnapshot(76).sql })
		insertOldSpan(db)
		insertOldLogs(db)
	}, 120_000)

	afterAll(async () => {
		db.close()
		if (root) await rm(root, { recursive: true, force: true })
	})

	test("answers the detail reads that do not ask for the columns", () => {
		expect(spanFidelity(db, OLD_SPAN, false)).toEqual([null, null, null, null])
		expect(logDetail(db, AT_MS, "old-event", false)).toEqual({
			body: "old event",
			exactTimestamp: nanoText(AT_MS),
			observedTimestamp: null,
			eventName: "checkout.failed",
			droppedAttributesCount: null,
		})

		// filters on the event name through the attribute
		const rows = run(db, CH.compile(CH.logsListQuery({ eventNames: ["checkout.failed"] }), window))
		expect(Arr.map(rows, (row) => row.body)).toEqual(["old event"])

		// The fallback keys on the engine naming the column: this is that wording, from a real engine.
		// names the missing column when a read asks for one
		const span = driftOf(() => spanFidelity(db, OLD_SPAN, true))
		expect(span.message).toContain("traces.Flags")
		expect(isMissingSpanFidelityColumns(span)).toBe(true)
		const log = driftOf(() => logDetail(db, AT_MS, "old-event", true))
		expect(isMissingLogFidelityColumns(log)).toBe(true)
		const filtered = driftOf(() =>
			run(
				db,
				CH.compile(
					CH.logsListQuery({ eventNames: ["checkout.failed"], eventNameSource: "column" }),
					window,
				),
			),
		)
		expect(isMissingLogFidelityColumns(filtered)).toBe(true)
	})
})
