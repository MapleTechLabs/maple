// The hourly span-metrics calls rollup on a real ClickHouse engine (chDB): a counter that
// climbs by one per second has to read as a rate of 1/s in every bucket, the first and the
// partial last one included.

import { floor } from "@maple/math"
import { afterAll, beforeAll, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import schemaSql from "@maple/local-server/schema/local-schema.sql" with { type: "text" }
import { Chdb } from "@maple/local-server/chdb"
import { decodeJsonEachRow } from "@maple/local-server/chdb-rows"
import * as CH from "@maple/query-engine/ch"
import { normalizeSqlForClickHouseClient } from "@maple/query-engine/execution"
import { DateTime, Array as Arr, Schema, String as Str } from "effect"
import { describeWithChdb } from "./libchdb-test-support"

const ORG = "org_span_calls"
const METRIC = "traces.span.metrics.calls"
// Yesterday, not a fixed date: the rollup's 90-day TTL would drop an older day's rows in a merge.
const DAY = Str.slice(
	0,
	10,
)(DateTime.formatIso(DateTime.makeUnsafe(DateTime.nowUnsafe().epochMilliseconds - 24 * 60 * 60 * 1000)))

const Row = Schema.Struct({
	bucket: Schema.String,
	value: CH.CHNumber,
})
const decodeRows = decodeJsonEachRow(Row)

const twoDigits = (n: number): string => Str.padStart(2, "0")(String(n))
const clock = (minute: number): string =>
	`${DAY} ${twoDigits(floor(minute / 60))}:${twoDigits(minute % 60)}:00`

describeWithChdb("span-metrics calls hourly rate", () => {
	let dir = ""
	let db: Chdb

	beforeAll(() => {
		dir = mkdtempSync(join(tmpdir(), "maple-span-calls-"))
		db = Chdb.open({ dataDir: dir, schemaSql })
		// One cumulative sample a minute from 00:00 to 15:30, value = seconds since 00:00.
		const rows = Arr.makeBy(15 * 60 + 31, (minute) => {
			return `('${ORG}', 'api', '${METRIC}', {'span.kind': 'SPAN_KIND_SERVER'}, '${clock(0)}', '${clock(minute)}', ${minute * 60}, 2, true)`
		})
		db.exec(
			`INSERT INTO metrics_sum (OrgId, ServiceName, MetricName, Attributes, StartTimeUnix, TimeUnix, Value, AggregationTemporality, IsMonotonic) VALUES ${Arr.join(rows, ", ")}`,
		)
	})

	afterAll(() => {
		db.close()
		rmSync(dir, { recursive: true, force: true })
	})

	const rates = (startTime: string, endTime: string, bucketSeconds: number) => {
		const compiled = CH.compileUnsafe(
			CH.metricsTimeseriesRateQuery({ metricName: METRIC, bucketSeconds }),
			{ orgId: ORG, metricName: METRIC, startTime, endTime, bucketSeconds },
		)
		expect(compiled.sql).toContain("span_metrics_calls_hourly")
		return decodeRows(db.query(normalizeSqlForClickHouseClient(compiled.sql)))
	}

	test("6h buckets: the first bucket diffs against the previous one, the partial last one is not diluted", () => {
		const rows = rates(`${DAY} 06:00:00`, `${DAY} 15:30:00`, 21600)
		expect(Arr.map(rows, (r) => r.bucket)).toEqual([`${DAY} 06:00:00`, `${DAY} 12:00:00`])
		expect(rows[0]?.value).toBeCloseTo(1, 3)
		// Hour 11's last sample is at 11:59, so the partial bucket reads one extra minute.
		expect(rows[1]?.value).toBeCloseTo(1, 1)
	})

	test("1h buckets: the first hour of the window is not zero", () => {
		const rows = rates(`${DAY} 06:00:00`, `${DAY} 09:00:00`, 3600)
		expect(Arr.map(rows, (r) => r.bucket)).toEqual([
			`${DAY} 06:00:00`,
			`${DAY} 07:00:00`,
			`${DAY} 08:00:00`,
		])
		for (const row of rows) expect(row.value).toBeCloseTo(1, 3)
	})
	test("a past window ending mid-hour reads no samples past its end", () => {
		// Samples run to 15:30, past this window: hour 14 would read up to 14:59 over 60s.
		const rows = rates(`${DAY} 11:00:00`, `${DAY} 14:01:00`, 3600)
		expect(Arr.map(rows, (r) => r.bucket)).toEqual([
			`${DAY} 11:00:00`,
			`${DAY} 12:00:00`,
			`${DAY} 13:00:00`,
		])
		for (const row of rows) expect(row.value).toBeCloseTo(1, 3)
	})
})
