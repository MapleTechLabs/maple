// Counter increases on a real ClickHouse engine (chDB): delta points, restarts, partial windows,
// two instrumentation scopes and a point on the inclusive end of a capped chart.

import { afterAll, beforeAll, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import schemaSql from "@maple/local-server/schema/local-schema.sql" with { type: "text" }
import { Chdb } from "@maple/local-server/chdb"
import { decodeJsonEachRow } from "@maple/local-server/chdb-rows"
import * as CH from "@maple/query-engine/ch"
import { normalizeSqlForClickHouseClient } from "@maple/query-engine/execution"
import { DateTime, Array as Arr, Record as Rec, Schema, String as Str } from "effect"
import { describeWithChdb } from "./libchdb-test-support"

const ORG = "org_counters"
const METRIC = "app.calls"
// Yesterday, not a fixed date: the 90-day TTL would drop an older day's rows in a merge.
const DAY = Str.slice(
	0,
	10,
)(DateTime.formatIso(DateTime.makeUnsafe(DateTime.nowUnsafe().epochMilliseconds - 24 * 60 * 60 * 1000)))
const at = (time: string): string => `${DAY} ${time}:00`

const Row = Schema.Struct({ groupName: Schema.String, value: CH.CHNumber })
const decodeRows = decodeJsonEachRow(Row)

interface Point {
	readonly service: string
	readonly metric?: string
	readonly scope?: string
	readonly start: string
	readonly time: string
	readonly value: number
	readonly temporality?: 1 | 2
}

const POINTS: ReadonlyArray<Point> = [
	{ service: "steady", start: "09:00", time: "09:50", value: 100 },
	{ service: "steady", start: "09:00", time: "10:20", value: 120 },
	{ service: "steady", start: "09:00", time: "10:50", value: 130 },
	{ service: "restart", start: "09:00", time: "09:50", value: 100 },
	{ service: "restart", start: "09:00", time: "10:20", value: 120 },
	{ service: "restart", start: "10:30", time: "10:50", value: 30 },
	{ service: "delta", start: "09:40", time: "09:50", value: 100, temporality: 1 },
	{ service: "delta", start: "09:50", time: "10:20", value: 20, temporality: 1 },
	{ service: "delta", start: "10:20", time: "10:50", value: 10, temporality: 1 },
	{ service: "api", metric: "requests", scope: "libA", start: "08:00", time: "09:58", value: 100 },
	{ service: "api", metric: "requests", scope: "libB", start: "08:00", time: "09:59", value: 1000 },
	{ service: "api", metric: "requests", scope: "libA", start: "08:00", time: "10:01", value: 101 },
	{ service: "api", metric: "requests", scope: "libB", start: "08:00", time: "10:02", value: 1002 },
	{ service: "inside", metric: "load", start: "10:00", time: "10:30", value: 9 },
	{ service: "at-end", metric: "load", start: "10:00", time: "11:00", value: 11 },
]

describeWithChdb("counter increases", () => {
	let dir = ""
	let db: Chdb

	beforeAll(() => {
		dir = mkdtempSync(join(tmpdir(), "maple-counter-increase-"))
		db = Chdb.open({ dataDir: dir, schemaSql })
		const rows = Arr.map(
			POINTS,
			(p) =>
				`('${ORG}', '${p.service}', '${p.metric ?? METRIC}', '${p.scope ?? ""}', '${at(p.start)}', '${at(p.time)}', ${p.value}, ${p.temporality ?? 2}, true)`,
		)
		db.exec(
			`INSERT INTO metrics_sum (OrgId, ServiceName, MetricName, ScopeName, StartTimeUnix, TimeUnix, Value, AggregationTemporality, IsMonotonic) VALUES ${Arr.join(rows, ", ")}`,
		)
	})

	afterAll(() => {
		db.close()
		rmSync(dir, { recursive: true, force: true })
	})

	const params = (metricName: string, start: string, end: string) => ({
		orgId: ORG,
		metricName,
		startTime: at(start),
		endTime: at(end),
		bucketSeconds: 3600,
	})
	const read = ({ sql }: { readonly sql: string }) => {
		const rows = decodeRows(db.query(normalizeSqlForClickHouseClient(sql)))
		return Rec.fromEntries(Arr.map(rows, (row) => [row.groupName, row.value]))
	}

	test("hourly buckets count delta points, traffic after a restart and partial windows", () => {
		const calls = CH.metricsTimeseriesRateQuery({
			metric: "increase",
			metricName: METRIC,
			groupBy: ["service"],
			bucketSeconds: 3600,
		})
		expect(read(CH.compileUnsafe(calls, params(METRIC, "10:00", "11:00")))).toEqual({
			steady: 30,
			restart: 50,
			delta: 30,
		})
		expect(read(CH.compileUnsafe(calls, params(METRIC, "10:30", "11:00")))).toEqual({
			steady: 10,
			restart: 30,
			delta: 10,
		})
		expect(read(CH.compileUnsafe(calls, params(METRIC, "10:00", "10:30")))).toEqual({
			steady: 20,
			restart: 20,
			delta: 20,
		})
	})

	test("counters of two instrumentation scopes stay two series", () => {
		const increase = CH.metricsTimeseriesRateQuery({
			metric: "increase",
			metricName: "requests",
			groupBy: ["service"],
			bucketSeconds: 3600,
		})
		expect(read(CH.compileUnsafe(increase, params("requests", "10:00", "11:00")))).toEqual({ api: 3 })
	})

	test("a point on the end of the range counts toward the series cap, as charts draw its bucket", () => {
		const capped = CH.metricsTimeseriesQuery({
			metricType: "sum",
			metric: "avg",
			groupBy: ["service"],
			seriesLimit: 1,
		})
		expect(read(CH.compileUnsafe(capped, params("load", "10:00", "11:00")))).toEqual({ "at-end": 11 })
	})
})
