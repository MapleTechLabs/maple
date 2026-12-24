// `gcp_metrics_hourly` on a real ClickHouse engine: the Google Cloud infra reads take whole hours from
// it and the partial hours at each end from raw points, which must read what raw points alone read.
import { afterAll, beforeAll, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { compileUnsafe } from "@maple-dev/effect-orm/clickhouse"
import { OrgId } from "@maple/domain"
import {
	GCP_INFRA_SERVICE_IDS,
	GCP_INFRA_SOURCE_IDS,
	GCP_INFRA_SOURCES,
	gcpInfraMetrics,
	gcpInfraServiceName,
	type GcpInfraSourceId,
} from "@maple/domain/gcp-infra"
import { gcpMetricPointAttributes, type GcpMetric } from "@maple/domain/gcp-metrics"
import { formatWarehouseDateTimeMs } from "@maple/query-engine"
import { normalizeSqlForClickHouseClient } from "@maple/query-engine/execution"
import * as Integrations from "@maple/query-engine-integrations"
import schemaSql from "@maple/local-server/schema/local-schema.sql" with { type: "text" }
import { Chdb } from "@maple/local-server/chdb"
import { Array as Arr, DateTime, Record as Rec } from "effect"
import { describeWithChdb } from "./libchdb-test-support"

const ORG = OrgId.make("org_gcp_rollup")
const MINUTE_MS = 60_000
const HOUR_MS = 3_600_000
// Yesterday, so the raw tables' TTL keeps every point.
const DAY_MS = Math.floor(DateTime.nowUnsafe().epochMilliseconds / 86_400_000) * 86_400_000 - 86_400_000
const at = (offsetMs: number) => formatWarehouseDateTimeMs(DAY_MS + offsetMs)

const WORKLOADS = ["one", "two"]
const keysOf = (source: GcpInfraSourceId, workload: string) =>
	Arr.map(GCP_INFRA_SOURCES[source].identity, (_, index) => `${workload}-${index}`)

const mapLiteral = (entries: Readonly<Record<string, string>>) =>
	Rec.size(entries) === 0
		? "map()"
		: `map(${Arr.join(
				Arr.map(Rec.toEntries(entries), ([key, value]) => `'${key}', '${value}'`),
				", ",
			)})`

/** A metric's series: two values of every label it carries, combined as the poller stores them. */
const pointAttributes = (metric: GcpMetric): ReadonlyArray<Readonly<Record<string, string>>> =>
	Arr.reduce(
		gcpMetricPointAttributes(metric),
		Arr.of<Readonly<Record<string, string>>>({}),
		(series, label) =>
			Arr.flatMap(series, (attributes) => [
				{ ...attributes, [label]: "a" },
				{ ...attributes, [label]: "b" },
			]),
	)

// A point every 20 minutes over 8 hours, so every hour seam holds one.
const STEPS = Arr.range(0, 24)
/** Whole and half values: their sums are exact in any order, so the tiers compare with equality. */
const valueAt = (series: number, step: number) => ((series * 7 + step * 3) % 23) / 2

const rowsFor = (table: "sum" | "gauge") =>
	Arr.flatMap(GCP_INFRA_SOURCE_IDS, (source) =>
		Arr.flatMap(WORKLOADS, (workload) =>
			Arr.flatMap(
				Arr.filter(
					gcpInfraMetrics(source),
					(metric) => (metric.kind === "sum") === (table === "sum"),
				),
				(metric: GcpMetric, metricIndex) =>
					Arr.flatMap(pointAttributes(metric), (attributes, series) => {
						const keys = keysOf(source, workload)
						const resource = {
							// Not an identity attribute: the rollup drops it, and nothing may read it.
							"cloud.provider": `gcp-${series}`,
							...Rec.fromEntries(
								Arr.map(
									GCP_INFRA_SOURCES[source].identity,
									([, attribute], index) => [attribute, keys[index] ?? ""] as const,
								),
							),
						}
						return Arr.map(
							STEPS,
							(step) =>
								`('${ORG}', ${mapLiteral(resource)}, '${gcpInfraServiceName(source, keys)}', '${metric.name}', ${mapLiteral(attributes)}, '${at(step * 20 * MINUTE_MS)}', ${valueAt(metricIndex + series, step)})`,
						)
					}),
			),
		),
	)

const WINDOWS = [
	{ label: "whole hours", start: HOUR_MS, end: 7 * HOUR_MS },
	{
		label: "inside an hour at both ends",
		start: HOUR_MS + 10 * MINUTE_MS,
		end: 6 * HOUR_MS + 30 * MINUTE_MS,
	},
	{ label: "inside one hour", start: 3 * HOUR_MS + 10 * MINUTE_MS, end: 3 * HOUR_MS + 50 * MINUTE_MS },
	{ label: "starting half a second past an hour", start: 2 * HOUR_MS + 500, end: 5 * HOUR_MS },
	{ label: "ending on a point", start: HOUR_MS, end: 4 * HOUR_MS + 20 * MINUTE_MS },
	{ label: "wider than the data", start: -3 * HOUR_MS, end: 12 * HOUR_MS },
]

describeWithChdb("gcp_metrics_hourly", () => {
	let root = ""
	let db: Chdb

	const rows = (sql: string): ReadonlyArray<Record<string, unknown>> =>
		JSON.parse(db.query(`${normalizeSqlForClickHouseClient(sql)} FORMAT JSON`)).data

	beforeAll(() => {
		root = mkdtempSync(join(tmpdir(), "maple-gcp-rollup-"))
		db = Chdb.open({ dataDir: join(root, "data"), schemaSql })
		for (const table of ["sum", "gauge"] as const) {
			db.exec(
				`INSERT INTO metrics_${table} (OrgId, ResourceAttributes, ServiceName, MetricName, Attributes, TimeUnix, Value) VALUES ${Arr.join(rowsFor(table), ",\n")}`,
			)
		}
		// Not written by the views: another source's metric, and Query Insights per statement.
		db.exec(
			`INSERT INTO metrics_sum (OrgId, ResourceAttributes, ServiceName, MetricName, Attributes, TimeUnix, Value) VALUES
			('${ORG}', map(), 'app', 'http.requests', map(), '${at(HOUR_MS)}', 1),
			('${ORG}', map(), 'gcp/cloudsql_database', 'gcp.cloud_sql.query.statement.calls', map(), '${at(HOUR_MS)}', 1)`,
		)
	})

	afterAll(() => {
		db.close()
		rmSync(root, { recursive: true, force: true })
	})

	test("holds every metric the pages read and nothing else", () => {
		const held = Arr.map(
			rows(`SELECT DISTINCT MetricName AS name FROM gcp_metrics_hourly ORDER BY name FORMAT JSON`),
			(row) => String(row.name),
		)
		const read = Arr.dedupe(
			Arr.flatMap(GCP_INFRA_SOURCE_IDS, (source) =>
				Arr.map(gcpInfraMetrics(source), (metric) => metric.name),
			),
		)
		expect(held).toEqual([...read].sort())
	})

	for (const window of WINDOWS) {
		const params = { orgId: ORG, startTime: at(window.start), endTime: at(window.end) }

		test(`a list reads the same on both tiers: ${window.label}`, () => {
			for (const service of GCP_INFRA_SERVICE_IDS) {
				const read = (tier: "hourly" | "raw") =>
					rows(compileUnsafe(Integrations.gcpInfraMetricsSQL(service, tier), params).sql)
				const raw = read("raw")
				expect(raw.length, service).toBeGreaterThan(0)
				expect(read("hourly"), service).toEqual([...raw])
			}
		})

		test(`charts and sparklines read the same on both tiers: ${window.label}`, () => {
			for (const bucketSeconds of [3600, 7200]) {
				const bucketed = { ...params, bucketSeconds }
				for (const source of GCP_INFRA_SOURCE_IDS) {
					const read = (tier: "hourly" | "raw") =>
						rows(
							compileUnsafe(
								Integrations.gcpInfraTimeseriesSQL(source, keysOf(source, "one"), tier),
								bucketed,
							).sql,
						)
					const raw = read("raw")
					expect(raw.length, source).toBeGreaterThan(0)
					expect(read("hourly"), source).toEqual([...raw])
				}
				for (const service of GCP_INFRA_SERVICE_IDS) {
					const read = (tier: "hourly" | "raw") =>
						rows(compileUnsafe(Integrations.gcpInfraSparklinesSQL(service, tier), bucketed).sql)
					expect(read("hourly"), service).toEqual([...read("raw")])
				}
			}
		})
	}

	test("lists an instance's databases from either tier", () => {
		const keys = keysOf("cloudSql", "one")
		// A third database, seen once at the top of the fourth hour.
		db.exec(
			`INSERT INTO metrics_gauge (OrgId, ResourceAttributes, ServiceName, MetricName, Attributes, TimeUnix, Value)
			SELECT OrgId, ResourceAttributes, ServiceName, MetricName, map('gcp.metric.labels.database', 'brief'), TimeUnix, 1
			FROM metrics_gauge
			WHERE ServiceName = '${gcpInfraServiceName("cloudSql", keys)}' AND MetricName = 'gcp.cloud_sql.postgresql.connection.count'
				AND Attributes['gcp.metric.labels.database'] = 'a' AND TimeUnix = '${at(4 * HOUR_MS)}'`,
		)
		for (const [start, end, databases] of [
			[1, 3, ["a", "b"]],
			[1, 6, ["a", "b", "brief"]],
			// The same hour, after its only point: the rollup's whole hour must not answer.
			[4.5, 4.9, ["a", "b"]],
			[4.5, 7, ["a", "b"]],
			// Its point is in a partial last hour.
			[2, 4.2, ["a", "b", "brief"]],
		] as const) {
			const params = { orgId: ORG, startTime: at(start * HOUR_MS), endTime: at(end * HOUR_MS) }
			const expected = Arr.map(databases, (database) => ({ database }))
			const read = (query: typeof Integrations.gcpCloudSqlDatabasesSQL) =>
				rows(compileUnsafe(query(keys), params).sql)
			expect(read(Integrations.gcpCloudSqlDatabasesSQL), `${start} to ${end}`).toEqual(expected)
			expect(rows(compileUnsafe(Integrations.gcpCloudSqlDatabasesRawSQL(keys), params).sql)).toEqual(
				expected,
			)
		}
	})

	test("counts a minute once over an instance's databases", () => {
		const connections = Arr.filter(
			rows(
				compileUnsafe(Integrations.gcpInfraMetricsSQL("cloudSql", "hourly"), {
					orgId: ORG,
					startTime: at(HOUR_MS),
					endTime: at(3 * HOUR_MS),
				}).sql,
			),
			(row) => row.metric === "gcp.cloud_sql.postgresql.connection.count",
		)
		// Two databases, seven readings each (both ends included): seven minutes, not fourteen points.
		expect(connections.length).toBeGreaterThan(0)
		expect(Arr.dedupe(Arr.map(connections, (row) => Number(row.samples)))).toEqual([7])
	})
})
