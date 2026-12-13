import { afterAll, beforeAll, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as CH from "@maple/query-engine/ch"
import { DateTime, Effect, Schema, Array as Arr, String as Str } from "effect"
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
const params = { orgId: LOCAL_ORG_ID, startTime: wire(nowMs - 6 * HOUR_MS), endTime: wire(nowMs) }

const row = (service: string, hoursAgo: number, unit: string) =>
	`('${LOCAL_ORG_ID}', '${hour(hoursAgo)}', 'gauge', '${service}', 'job.run.time', '', '${unit}', 0, 10, '${hour(hoursAgo)}', '${hour(hoursAgo)}')`

const decode = decodeJsonEachRow(Schema.Struct({ metricUnit: Schema.String }))

describeWithChdb("the units a metric declared in a window", () => {
	let root = ""
	let db: Chdb

	beforeAll(() => {
		root = mkdtempSync(join(tmpdir(), "maple-declared-units-"))
		db = Chdb.open({ dataDir: join(root, "data"), schemaSql })
		const rows = [
			// One service changed its unit between two hours, and wrote an hour with none after.
			row("checkout", 3, "ms"),
			row("checkout", 2, "s"),
			row("checkout", 1, ""),
			row("billing", 4, "us"),
		]
		db.exec(
			`INSERT INTO metric_catalog (OrgId, Hour, MetricType, ServiceName, MetricName, MetricDescription, MetricUnit, IsMonotonic, DataPointCount, FirstSeen, LastSeen) VALUES ${Arr.join(rows, ", ")}`,
		)
	})

	afterAll(() => {
		db?.close()
		if (root) rmSync(root, { recursive: true, force: true })
	})

	const units = async (serviceName?: string) => {
		const { sql } = await Effect.runPromise(
			CH.compile(
				CH.metricDeclaredUnitsQuery({ metricName: "job.run.time", metricType: "gauge", serviceName }),
				params,
			),
		)
		const rows = decode(db.query(Str.replace(/\s+FORMAT\s+\w+\s*$/, "\nFORMAT JSONEachRow")(sql)))
		return Arr.map(rows, (found) => found.metricUnit)
	}

	test("keeps both units of a service that changed its unit, newest first, and no blank one", async () => {
		expect(await units("checkout")).toEqual(["s", "ms"])
	})

	test("lists every service's units when no service is asked for", async () => {
		expect(await units()).toEqual(["s", "ms", "us"])
	})
})
