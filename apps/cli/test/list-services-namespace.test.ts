import { afterAll, beforeAll, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as CH from "@maple/query-engine/ch"
import { formatWarehouseDateTime } from "@maple/query-engine"
import { normalizeSqlForClickHouseClient } from "@maple/query-engine/execution"
import { DateTime, Effect, Array as Arr, String as Str } from "effect"
import schemaSql from "@maple/local-server/schema/local-schema.sql" with { type: "text" }
import { Chdb } from "@maple/local-server/chdb"
import { LOCAL_ORG_ID } from "../src/core/executor"
import { describeWithChdb } from "./libchdb-test-support"

// The services read behind `list_services`: entry spans with a `service.namespace` resource
// attribute through the overview rollups, read back with and without the namespace filter.

interface SpanSeed {
	readonly service: string
	readonly namespace: string
	readonly environment: string
	readonly spans: number
}

const SEEDS: ReadonlyArray<SpanSeed> = [
	{ service: "ledger", namespace: "payments", environment: "production", spans: 6 },
	{ service: "ledger", namespace: "payments-canary", environment: "staging", spans: 2 },
	{ service: "catalog-search", namespace: "shop", environment: "production", spans: 4 },
	// No namespace at all: listed, with an empty namespace, and dropped by any namespace filter.
	{ service: "cron-sweeper", namespace: "", environment: "production", spans: 1 },
]

describeWithChdb("list_services namespace", () => {
	let root = ""
	let db: Chdb
	const nowMs = DateTime.nowUnsafe().epochMilliseconds
	const atMs = nowMs - 20 * 60_000

	beforeAll(() => {
		root = mkdtempSync(join(tmpdir(), "maple-list-services-namespace-"))
		db = Chdb.open({ dataDir: join(root, "data"), schemaSql })
		const rows = Arr.flatMap(SEEDS, (seed, s) =>
			Arr.makeBy(seed.spans, (i) => {
				const namespace = seed.namespace === "" ? "" : `, 'service.namespace', '${seed.namespace}'`
				const resource = `map('deployment.environment', '${seed.environment}'${namespace})`
				return `('local', '${formatWarehouseDateTime(atMs + (s * 10 + i) * 1000)}', 't${s}-${i}', 's${s}-${i}', '', 'GET /', 'Server', '${seed.service}', 1000000, 'Ok', ${resource})`
			}),
		)
		db.exec(
			`INSERT INTO traces (OrgId, Timestamp, TraceId, SpanId, ParentSpanId, SpanName, SpanKind, ServiceName, Duration, StatusCode, ResourceAttributes) VALUES ${Arr.join(rows, ", ")}`,
		)
	})

	afterAll(() => {
		db?.close()
		if (root) rmSync(root, { recursive: true, force: true })
	})

	const overview = async (namespaces: ReadonlyArray<string> | undefined) => {
		const compiled = await Effect.runPromise(
			CH.compile(CH.serviceOverviewQuery({ namespaces }), {
				orgId: LOCAL_ORG_ID,
				startTime: formatWarehouseDateTime(nowMs - 2 * 3_600_000),
				endTime: formatWarehouseDateTime(nowMs),
			}),
		)
		const lines = Str.split("\n")(db.query(normalizeSqlForClickHouseClient(compiled.sql)))
		const rows = await Effect.runPromise(
			compiled.decodeRows(
				Arr.map(
					Arr.filter(lines, (line) => line !== ""),
					(line) => JSON.parse(line),
				),
			),
		)
		return Arr.map(rows, (row) => [row.serviceName, row.serviceNamespace, Number(row.throughput)])
	}

	test("every service comes back with the namespace its spans carry", async () => {
		expect(await overview(undefined)).toEqual([
			["ledger", "payments", 6],
			["catalog-search", "shop", 4],
			["ledger", "payments-canary", 2],
			["cron-sweeper", "", 1],
		])
	})

	test("a namespace filter keeps only that namespace's spans", async () => {
		expect(await overview(["payments"])).toEqual([["ledger", "payments", 6]])
		expect(await overview(["shop", "payments-canary"])).toEqual([
			["catalog-search", "shop", 4],
			["ledger", "payments-canary", 2],
		])
		expect(await overview(["no-such-namespace"])).toEqual([])
	})
})
