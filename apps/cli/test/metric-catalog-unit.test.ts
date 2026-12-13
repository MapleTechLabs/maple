import { afterAll, beforeAll, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as CH from "@maple/query-engine/ch"
import { DateTime, Effect, Schema, Array as Arr, Record as Rec, String as Str } from "effect"
import schemaSql from "@maple/local-server/schema/local-schema.sql" with { type: "text" }
import { Chdb } from "@maple/local-server/chdb"
import { LOCAL_ORG_ID } from "../src/core/executor"
import { decodeJsonEachRow } from "@maple/local-server/chdb-rows"
import { describeWithChdb } from "./libchdb-test-support"

const HOUR_MS = 3_600_000
const wire = (ms: number) =>
	Str.slice(0, 19)(Str.replace("T", " ")(DateTime.formatIso(DateTime.makeUnsafe(ms))))
const nowMs = DateTime.nowUnsafe().epochMilliseconds
const hour = (ago: number) => wire(Math.floor(nowMs / HOUR_MS) * HOUR_MS - ago * HOUR_MS)
const window = { startTime: wire(nowMs - 6 * HOUR_MS), endTime: wire(nowMs) }

const row = (metric: string, hoursAgo: number, unit: string, description = "") =>
	`('${LOCAL_ORG_ID}', '${hour(hoursAgo)}', 'histogram', 'api', '${metric}', '${description}', '${unit}', 0, 10, '${hour(hoursAgo)}', '${hour(hoursAgo)}')`

const decode = decodeJsonEachRow(
	Schema.Struct({
		metricName: Schema.String,
		metricUnit: Schema.String,
		metricDescription: Schema.String,
	}),
)

describeWithChdb("a metric's unit across catalog hours", () => {
	let root = ""
	let db: Chdb

	beforeAll(() => {
		root = mkdtempSync(join(tmpdir(), "maple-catalog-unit-"))
		db = Chdb.open({ dataDir: join(root, "data"), schemaSql })
		const rows = [
			// Declared seconds, then an hour written with no unit.
			row("http.server.request.duration", 3, "s", "Request duration"),
			row("http.server.request.duration", 1, ""),
			// Changed its unit: the newer declaration is the one in force.
			row("job.run.time", 3, "ms", "Run time, old wording"),
			row("job.run.time", 2, "s", "Run time"),
			row("queue.depth", 2, ""),
		]
		db.exec(
			`INSERT INTO metric_catalog (OrgId, Hour, MetricType, ServiceName, MetricName, MetricDescription, MetricUnit, IsMonotonic, DataPointCount, FirstSeen, LastSeen) VALUES ${Arr.join(rows, ", ")}`,
		)
	})

	afterAll(() => {
		db?.close()
		if (root) rmSync(root, { recursive: true, force: true })
	})

	test("the newest hour that declares a unit names it, and a metric that never does reads none", async () => {
		const { sql } = await Effect.runPromise(
			CH.compile(CH.listMetricsQuery({}), { orgId: LOCAL_ORG_ID, ...window }),
		)
		const rows = decode(db.query(Str.replace(/\s+FORMAT\s+\w+\s*$/, "\nFORMAT JSONEachRow")(sql)))
		expect(Rec.fromEntries(Arr.map(rows, (r) => [r.metricName, r.metricUnit]))).toEqual({
			"http.server.request.duration": "s",
			"job.run.time": "s",
			"queue.depth": "",
		})
		// The description follows the same rule: an hour written without one does not blank it.
		expect(Rec.fromEntries(Arr.map(rows, (r) => [r.metricName, r.metricDescription]))).toEqual({
			"http.server.request.duration": "Request duration",
			"job.run.time": "Run time",
			"queue.depth": "",
		})
	})
})
