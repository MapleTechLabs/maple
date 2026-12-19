// Points flagged NO_RECORDED_VALUE (a failed scrape) on a real ClickHouse engine (chDB). They
// are stored with Value 0 and Flags bit 1, and no gauge or sum read may take that 0 as a sample.

import { afterAll, beforeAll, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import schemaSql from "@maple/local-server/schema/local-schema.sql" with { type: "text" }
import { Chdb } from "@maple/local-server/chdb"
import { decodeJsonEachRow } from "@maple/local-server/chdb-rows"
import * as CH from "@maple/query-engine/ch"
import { normalizeSqlForClickHouseClient } from "@maple/query-engine/execution"
import { Array as Arr, DateTime, Schema, String as Str } from "effect"
import { describeWithChdb } from "./libchdb-test-support"

const ORG = "org_stale_points"
const COUNTER = "http.server.requests"
const GAUGE = "queue.depth"
// Hour-aligned and recent: the tables drop rows past their TTL at insert time.
const BASE_MS = Math.floor(DateTime.nowUnsafe().epochMilliseconds / 3_600_000) * 3_600_000 - 6 * 3_600_000
const clock = (minute: number): string =>
	Str.replace(
		"T",
		" ",
	)(Str.slice(0, 19)(DateTime.formatIso(DateTime.makeUnsafe(BASE_MS + minute * 60_000))))

const MINUTES = 20
const STALE_MINUTES: ReadonlyArray<number> = [10, 19]
// A long-lived counter: its lifetime count is what a false reset would add to one bucket.
const LIFETIME = 1_000_000
const GAUGE_VALUE = 50

const TimeseriesRow = Schema.Struct({ bucket: Schema.String, value: CH.CHNumber })
const decodeTimeseries = decodeJsonEachRow(TimeseriesRow)
const BreakdownRow = Schema.Struct({
	minValue: CH.CHNumber,
	avgValue: CH.CHNumber,
	sumValue: CH.CHNumber,
	count: CH.CHNumber,
})
const decodeBreakdown = decodeJsonEachRow(BreakdownRow)
const SparklineRow = Schema.Struct({ avgValue: CH.CHNumber, dataPointCount: CH.CHNumber })
const decodeSparklines = decodeJsonEachRow(SparklineRow)

describeWithChdb("no-recorded-value points on sum and gauge reads", () => {
	let dir = ""
	let db: Chdb

	beforeAll(() => {
		dir = mkdtempSync(join(tmpdir(), "maple-stale-points-"))
		db = Chdb.open({ dataDir: dir, schemaSql })
		// One sample a minute. The counter climbs one per second; a stale point replaces a sample.
		const samples = Arr.makeBy(MINUTES, (minute) => ({
			minute,
			stale: Arr.contains(STALE_MINUTES, minute),
		}))
		const counterRows = Arr.map(
			samples,
			({ minute, stale }) =>
				`('${ORG}', 'api', '${COUNTER}', '${clock(-60)}', '${clock(minute)}', ${stale ? 0 : LIFETIME + minute * 60}, ${stale ? 1 : 0}, 2, true)`,
		)
		db.exec(
			`INSERT INTO metrics_sum (OrgId, ServiceName, MetricName, StartTimeUnix, TimeUnix, Value, Flags, AggregationTemporality, IsMonotonic) VALUES ${Arr.join(counterRows, ", ")}`,
		)
		const gaugeRows = Arr.map(
			samples,
			({ minute, stale }) =>
				`('${ORG}', 'api', '${GAUGE}', '${clock(minute)}', ${stale ? 0 : GAUGE_VALUE}, ${stale ? 1 : 0})`,
		)
		db.exec(
			`INSERT INTO metrics_gauge (OrgId, ServiceName, MetricName, TimeUnix, Value, Flags) VALUES ${Arr.join(gaugeRows, ", ")}`,
		)
	})

	afterAll(() => {
		db.close()
		rmSync(dir, { recursive: true, force: true })
	})

	const range = { orgId: ORG, startTime: clock(5), endTime: clock(MINUTES), bucketSeconds: 300 }
	const run = (compiled: { readonly sql: string }) =>
		db.query(normalizeSqlForClickHouseClient(compiled.sql))
	const buckets = [clock(5), clock(10), clock(15)]

	test("a counter's rate has no spike and no zero around a stale point", () => {
		{
			const rows = decodeTimeseries(
				run(
					CH.compileUnsafe(CH.metricsTimeseriesRateQuery({ metricType: "sum" }), {
						...range,
						metricName: COUNTER,
					}),
				),
			)
			expect(Arr.map(rows, (r) => r.bucket)).toEqual(buckets)
			// The sample after the gap carries the gap's increase, so every bucket still reads 1/s
			// except the last, which ends on a stale point and misses that one minute.
			expect(Arr.map(rows, (r) => r.value)).toEqual([1, 1, 0.8])
		}
		{
			// a counter's increase does not count its lifetime after a stale point
			const rows = decodeTimeseries(
				run(
					CH.compileUnsafe(
						CH.metricsTimeseriesRateQuery({ metricType: "sum", metric: "increase" }),
						{
							...range,
							metricName: COUNTER,
						},
					),
				),
			)
			expect(Arr.map(rows, (r) => r.value)).toEqual([300, 300, 240])
		}
	})

	test("never reads the stale zero for a gauge aggregation", () => {
		for (const metric of ["min", "avg", "latest"] as const) {
			const rows = decodeTimeseries(
				run(
					CH.compileUnsafe(CH.metricsTimeseriesQuery({ metricType: "gauge", metric }), {
						...range,
						metricName: GAUGE,
					}),
				),
			)
			expect(Arr.map(rows, (r) => r.bucket)).toEqual(buckets)
			expect(Arr.map(rows, (r) => r.value)).toEqual([GAUGE_VALUE, GAUGE_VALUE, GAUGE_VALUE])
		}
	})

	test("a gauge breakdown leaves stale points out of every aggregate", () => {
		{
			const rows = decodeBreakdown(
				run(
					CH.compileUnsafe(CH.metricsBreakdownQuery({ metricType: "gauge" }), {
						...range,
						metricName: GAUGE,
					}),
				),
			)
			// 15 samples in [minute 5, minute 20), two of them stale.
			expect(rows).toEqual([
				{ minValue: GAUGE_VALUE, avgValue: GAUGE_VALUE, sumValue: 13 * 50, count: 13 },
			])
		}
		{
			// gauge sparklines average only recorded values
			const rows = decodeSparklines(
				run(
					CH.compileUnsafe(
						CH.metricsSparklinesQuery({ metricType: "gauge", metricNames: [GAUGE] }),
						range,
					),
				),
			)
			expect(rows).toEqual([
				{ avgValue: GAUGE_VALUE, dataPointCount: 5 },
				{ avgValue: GAUGE_VALUE, dataPointCount: 4 },
				{ avgValue: GAUGE_VALUE, dataPointCount: 4 },
			])
		}
	})
})
