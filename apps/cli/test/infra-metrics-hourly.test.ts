// `infra_metrics_hourly` on a real ClickHouse engine: its two views fold raw infra points into one row per
// series and hour, keep only the page keys, and carry the stats the infra pages read.
import { afterAll, beforeAll, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { formatWarehouseDateTime, formatWarehouseDateTimeMs } from "@maple/query-engine"
import schemaSql from "@maple/local-server/schema/local-schema.sql" with { type: "text" }
import { Chdb } from "@maple/local-server/chdb"
import { Array as Arr, String as Str } from "effect"
import { describeWithChdb } from "./libchdb-test-support"

const ORG = "org_infra_rollup"
// Yesterday, so every TTL keeps the points.
const DAY_MS = Math.floor(Date.now() / 86_400_000) * 86_400_000 - 86_400_000
const HOUR_MS = 3_600_000

/** `YYYY-MM-DD HH:MM:SS.mmm`, and its whole-second prefix. */
const at = (ms: number) => formatWarehouseDateTimeMs(ms)
const atSecond = (ms: number) => formatWarehouseDateTime(ms)
describeWithChdb("infra_metrics_hourly views", () => {
	let root = ""
	let db: Chdb

	beforeAll(() => {
		root = mkdtempSync(join(tmpdir(), "maple-infra-rollup-"))
		db = Chdb.open({ dataDir: join(root, "data"), schemaSql })
		// Two cores' idle points at two scrapes (cpu1 a little later), plus a point outside the rollup's list.
		db.exec(
			`INSERT INTO metrics_gauge (OrgId, ResourceAttributes, ServiceName, MetricName, Attributes, TimeUnix, Value) VALUES
			('${ORG}', map('host.name', 'h1', 'os.type', 'linux', 'process.pid', '7'), 'hostmetrics', 'system.cpu.utilization', map('cpu', 'cpu0', 'state', 'idle'), '${at(DAY_MS + 10 * HOUR_MS + 10 * 1000)}', 0.5),
			('${ORG}', map('host.name', 'h1', 'os.type', 'linux', 'process.pid', '7'), 'hostmetrics', 'system.cpu.utilization', map('cpu', 'cpu1', 'state', 'idle'), '${at(DAY_MS + 10 * HOUR_MS + 15 * 1000)}', 0.25),
			('${ORG}', map('host.name', 'h1', 'os.type', 'linux', 'process.pid', '7'), 'hostmetrics', 'system.cpu.utilization', map('cpu', 'cpu0', 'state', 'idle'), '${at(DAY_MS + 10 * HOUR_MS + 30 * 60_000 + 10 * 1000)}', 0),
			('${ORG}', map('host.name', 'h1', 'os.type', 'linux', 'process.pid', '7'), 'hostmetrics', 'system.cpu.utilization', map('cpu', 'cpu1', 'state', 'idle'), '${at(DAY_MS + 10 * HOUR_MS + 30 * 60_000 + 20 * 1000)}', 0.75),
			('${ORG}', map('host.name', 'h1'), 'app', 'http.server.duration', map(), '${at(DAY_MS + 10 * HOUR_MS + 10 * 1000)}', 3)`,
		)
	})

	afterAll(() => {
		db.close()
		rmSync(root, { recursive: true, force: true })
	})

	// Each period is its own row, so a short-period source's hours expire with its raw points.
	test("keeps each raw point's retention period", () => {
		db.exec(
			`INSERT INTO metrics_gauge (OrgId, ResourceAttributes, ServiceName, MetricName, Attributes, TimeUnix, Value, RetentionDays) VALUES
			('org_infra_retention', map('host.name', 'h7'), 'hostmetrics', 'system.memory.utilization', map('state', 'used'), '${at(DAY_MS + 10 * HOUR_MS)}', 0.5, 7),
			('org_infra_retention', map('host.name', 'h7'), 'hostmetrics', 'system.memory.utilization', map('state', 'used'), '${at(DAY_MS + 10 * HOUR_MS + 60_000)}', 0.7, 30)`,
		)
		const rows = db.query(
			`SELECT RetentionDays AS days, sum(Samples) AS samples FROM infra_metrics_hourly WHERE OrgId = 'org_infra_retention' GROUP BY RetentionDays ORDER BY RetentionDays FORMAT JSONEachRow`,
		)
		expect(Arr.map(Str.split(Str.trim(rows), "\n"), (line) => JSON.parse(line))).toEqual([
			{ days: 7, samples: 1 },
			{ days: 30, samples: 1 },
		])
	})

	test("folds a host's cores into one row per hour with every stat", () => {
		const rows = db.query(
			`SELECT MetricType, MetricName, toString(Hour) AS hour, toJSONString(Resource) AS resource, toJSONString(Point) AS point,
				sum(Total) AS total, sum(Samples) AS samples, max(Peak) AS peak, min(Floor) AS floor,
				sum(PositiveTotal) AS positiveTotal, sum(PositiveSamples) AS positiveSamples, min(PositiveFloor) AS positiveFloor,
				toString(min(FirstSeen)) AS firstSeen, toString(max(LastSeen)) AS lastSeen,
				argMinMerge(Earliest) AS earliest, argMaxMerge(Latest) AS latest, toString(argMaxMerge(PeakAt)) AS peakAt
			FROM infra_metrics_hourly WHERE OrgId = '${ORG}'
			GROUP BY MetricType, MetricName, Hour, Resource, Point
			FORMAT JSONEachRow`,
		)
		expect(Arr.map(Str.split(Str.trim(rows), "\n"), (line) => JSON.parse(line))).toEqual([
			{
				MetricType: "gauge",
				MetricName: "system.cpu.utilization",
				hour: atSecond(DAY_MS + 10 * HOUR_MS),
				resource: JSON.stringify({ "host.name": "h1", "os.type": "linux" }),
				point: JSON.stringify({ state: "idle" }),
				total: 1.5,
				samples: 4,
				peak: 0.75,
				floor: 0,
				positiveTotal: 1.5,
				positiveSamples: 3,
				positiveFloor: 0.25,
				firstSeen: `${at(DAY_MS + 10 * HOUR_MS + 10_000)}000000`,
				lastSeen: `${at(DAY_MS + 10 * HOUR_MS + 30 * 60_000 + 20_000)}000000`,
				earliest: 0.5,
				latest: 0.75,
				peakAt: `${at(DAY_MS + 10 * HOUR_MS + 30 * 60_000 + 20_000)}000000`,
			},
		])
	})
})
