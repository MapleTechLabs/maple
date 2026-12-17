import { afterAll, beforeAll, expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DateTime, Effect, Number as Num, Order, Schema, Array as Arr, String as Str } from "effect"
import { Chdb } from "@maple/local-server/chdb"
import { decodeJsonEachRow } from "@maple/local-server/chdb-rows"
import { localSchemaSnapshot } from "@maple/local-server/local-schema-history"
import { describeWithChdb } from "./libchdb-test-support"
import { migrationStep, openStore } from "./local-store-step-test-support"

const HOUR_MS = 3_600_000
const iso = (ms: number) =>
	Str.replace("Z", "")(Str.replace("T", " ")(DateTime.formatIso(DateTime.makeUnsafe(ms))))
const SPAN_COLUMNS =
	"OrgId, Timestamp, TraceId, SpanId, ParentSpanId, SpanName, SpanKind, ServiceName, Duration, StatusCode, SpanAttributes"

/** A database call under an alias, and a call named only by `peer.service`. */
const spanRows = (atMs: number, prefix: string) =>
	Arr.join(
		[
			`('local', '${iso(atMs)}', '${prefix}-t1', '${prefix}-s1', '', 'query', 'Client', 'checkout', 5000000, 'Ok', map('db.system', 'postgres', 'db.namespace', 'orders'))`,
			`('local', '${iso(atMs)}', '${prefix}-t2', '${prefix}-s2', '', 'call', 'Client', 'checkout', 5000000, 'Ok', map('peer.service', 'payments-gateway'))`,
		],
		", ",
	)

const decodeKeys = decodeJsonEachRow(Schema.Struct({ key: Schema.String, calls: Schema.String }))

/** `key xN` per distinct key of an edge rollup, sorted. */
const edgeKeys = (db: Chdb, table: string, key: string) =>
	Arr.sort(
		Arr.map(
			decodeKeys(
				db.query(
					`SELECT toString(${key}) AS key, toString(sum(CallCount)) AS calls FROM ${table} WHERE OrgId = 'local' GROUP BY key FORMAT JSONEachRow`,
				),
			),
			(row) => `${row.key} x${row.calls}`,
		),
		Order.String,
	)

const DB_TABLES = [
	"service_map_db_edges_hourly",
	"service_map_db_edges_minutely",
	"service_map_db_query_shapes_hourly",
] as const

describeWithChdb("v74 -> v75 dependency edge views", () => {
	const STEP_ID = "local-0074-to-0075-dependency-edges-peer-service-rpc"
	let root = ""
	const nowMs = DateTime.nowUnsafe().epochMilliseconds
	const oldMs = Num.subtract(nowMs, Num.multiply(3, HOUR_MS))
	const edgeState = (db: Chdb) => ({
		databases: Arr.map(DB_TABLES, (table) => edgeKeys(db, table, "DbSystem")),
		external: edgeKeys(db, "service_external_edges_hourly", "TargetName"),
	})
	const v75 = { schemaSql: localSchemaSnapshot(75).sql, bootstrapSchema: false }
	let kept: ReturnType<typeof edgeState>
	let fresh: ReturnType<typeof edgeState>

	// The step runs once, here, so each test passes on its own. `kept` is read before the new
	// spans go in: it is what the migration alone left behind.
	beforeAll(async () => {
		root = await mkdtemp(join(tmpdir(), "maple-dependency-edge-views-"))
		const sourceDataDir = join(root, "source", "data")
		const targetDataDir = join(root, "target", "data")
		const db = Chdb.open({ dataDir: sourceDataDir, schemaSql: localSchemaSnapshot(74).sql })
		db.exec(`INSERT INTO traces (${SPAN_COLUMNS}) VALUES ${spanRows(oldMs, "old")}`)
		db.close()
		const { migration, context } = migrationStep(STEP_ID, sourceDataDir, targetDataDir, nowMs)
		const state = await Effect.runPromise(migration.preflight(context))
		await Effect.runPromise(migration.prepareTarget(context, state))
		const progress = await Effect.runPromise(migration.apply(context, state, undefined))
		await Effect.runPromise(migration.verify(context, state, progress))
		kept = await openStore(targetDataDir, edgeState, v75)
		fresh = await openStore(
			targetDataDir,
			(store) => {
				store.exec(`INSERT INTO traces (${SPAN_COLUMNS}) VALUES ${spanRows(nowMs, "new")}`)
				return edgeState(store)
			},
			v75,
		)
	})

	afterAll(async () => {
		if (root) await rm(root, { recursive: true, force: true })
	})

	test("keeps the rows the old views wrote, under the spelling the span sent", () => {
		expect(kept.databases).toEqual([["postgres x1"], ["postgres x1"], ["postgres x1"]])
		// The old view dropped a span named only by `peer.service`; nothing is backfilled.
		expect(kept.external).toEqual([])
	})

	test("the recreated views key new spans on the canonical system and on peer.service", () => {
		const both = ["postgres x1", "postgresql x1"]
		expect(fresh.databases).toEqual([both, both, both])
		expect(fresh.external).toEqual(["payments-gateway x1"])
	})
})
