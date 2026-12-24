// A container's restarts over a window, on the real ClickHouse engine (chDB): every rise of the
// counter on each host, whatever order rows arrive in, and nothing for a recreated container.

import { afterAll, beforeAll, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { CH } from "@maple/query-engine"
import { normalizeSqlForClickHouseClient } from "@maple/query-engine/execution"
import schemaSql from "@maple/local-server/schema/local-schema.sql" with { type: "text" }
import { Chdb } from "@maple/local-server/chdb"
import { OrgId } from "@maple/domain"
import { DateTime, Array as Arr, Schema, String as Str } from "effect"
import { describeWithChdb } from "./libchdb-test-support"

const ORG = OrgId.make("org_restarts")
const START_MS = DateTime.nowUnsafe().epochMilliseconds - 3_600_000
const chDateTime = (ms: number): string =>
	Str.slice(0, 19)(Str.replace("T", " ")(DateTime.formatIso(DateTime.makeUnsafe(ms))))

/** Minute, host, container id, counter: `web` restarts twice, is recreated, then restarts once. */
const SAMPLES: ReadonlyArray<readonly [number, string, string, number]> = [
	[3, "a", "one", 5],
	[1, "a", "one", 3],
	[2, "a", "one", 4],
	[4, "a", "two", 0],
	[5, "a", "two", 1],
	// The same name on another host, which never restarted.
	[1, "b", "three", 40],
	[5, "b", "three", 40],
]

const decodeRow = Schema.decodeUnknownSync(
	Schema.fromJsonString(Schema.Struct({ restartsDelta: Schema.Finite })),
)

describeWithChdb("container restarts on chDB", () => {
	let root: string
	let db: Chdb

	beforeAll(() => {
		root = mkdtempSync(join(tmpdir(), "maple-container-restarts-"))
		db = Chdb.open({ dataDir: join(root, "data"), schemaSql })
		const rows = Arr.map(
			SAMPLES,
			([minute, host, id, value]) =>
				`('${ORG}', 'container.restarts', '${chDateTime(START_MS + minute * 60_000)}', ${value}, map('container.name', 'web', 'container.id', '${id}', 'host.name', '${host}'))`,
		)
		db.exec(
			`INSERT INTO metrics_sum (OrgId, MetricName, TimeUnix, Value, ResourceAttributes) VALUES ${Arr.join(rows, ", ")}`,
		)
	})

	afterAll(() => {
		db?.close()
		if (root) rmSync(root, { recursive: true, force: true })
	})

	const restarts = (containerName: string) => {
		const { sql } = CH.compileUnsafe(CH.containerCountersSummaryQuery({ containerName }), {
			orgId: ORG,
			startTime: chDateTime(START_MS),
			endTime: chDateTime(START_MS + 3_600_000),
		})
		const lines = Str.split("\n")(db.query(normalizeSqlForClickHouseClient(sql)))
		return Arr.map(Arr.filter(lines, Str.isNonEmpty), (line) => decodeRow(line).restartsDelta)
	}

	test("counts rises only, and zero where the counter was never sampled", () => {
		expect(restarts("web")).toEqual([3])
		expect(restarts("unknown")).toEqual([0])
	})
})
