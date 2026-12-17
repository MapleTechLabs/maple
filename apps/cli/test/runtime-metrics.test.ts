// The service page's Runtime card on a real ClickHouse engine (chDB): which runtime a service
// runs on, which of a renamed metric's names it reports, and the value each series reads. A Go
// service on the current names and a Node.js service on the older ones, whose lag is in nanoseconds.

import { afterAll, beforeAll, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { OrgId } from "@maple/domain"
import { QueryEngineExecuteRequest } from "@maple/domain/query-engine"
import { runtimePanelSeries, serviceRuntimeIdentity, type RuntimeId } from "@maple/domain/runtime-metrics"
import { runtimeSeriesDraft } from "@maple/domain/runtime-metrics-query"
import schemaSql from "@maple/local-server/schema/local-schema.sql" with { type: "text" }
import { Chdb } from "@maple/local-server/chdb"
import { decodeJsonEachRow } from "@maple/local-server/chdb-rows"
import { baselineWarehouseCapabilities } from "@maple/query-engine"
import * as CH from "@maple/query-engine/ch"
import { compiledQueryOf, normalizeSqlForClickHouseClient } from "@maple/query-engine/execution"
import { buildTimeseriesQuerySpec } from "@maple/query-engine/query-builder"
import { makeQueryEngineExecute, type QueryEngineWarehouse } from "@maple/query-engine/runtime"
import { Array as Arr, DateTime, Effect, Number as Num, Record as Rec, Schema, String as Str } from "effect"
import { describeWithChdb } from "./libchdb-test-support"

const ORG = "org_runtime_metrics"
const tenant = { orgId: Schema.decodeSync(OrgId)(ORG) }

// Hour-aligned and recent: the tables drop rows past their TTL at insert time.
const HOUR_MS = 3_600_000
const BASE_MS = Math.floor(DateTime.nowUnsafe().epochMilliseconds / HOUR_MS) * HOUR_MS - 3 * HOUR_MS
const clock = (minute: number): string =>
	Str.slice(
		0,
		19,
	)(Str.replace("T", " ")(DateTime.formatIso(DateTime.makeUnsafe(BASE_MS + minute * 60_000))))
const MINUTES = Arr.makeBy(20, (minute) => minute)
const WINDOW = { startTime: clock(0), endTime: clock(20) }

const attrs = (map: Readonly<Record<string, string>>): string =>
	Rec.isEmptyRecord(map)
		? "map()"
		: `map(${Arr.join(
				Arr.flatMap(Rec.toEntries(map), ([key, value]) => [`'${key}'`, `'${value}'`]),
				", ",
			)})`

interface Level {
	readonly service: string
	readonly metric: string
	readonly instance: string
	readonly attributes?: Readonly<Record<string, string>>
	readonly value: number
}

// One sample a minute per series, the same value each time: an average is the value, and a sum of
// the samples in a bucket would read five times high.
const levelRows = (levels: ReadonlyArray<Level>, extra: string) =>
	Arr.join(
		Arr.flatMap(levels, (level) =>
			Arr.map(
				MINUTES,
				(minute) =>
					`('${ORG}', '${level.service}', '${level.metric}', ${attrs({ "service.instance.id": level.instance })}, ${attrs(level.attributes ?? {})}, '${clock(minute)}', ${level.value}${extra})`,
			),
		),
		", ",
	)

const MB = 1_048_576
const GO_LEVELS: ReadonlyArray<Level> = [
	{
		service: "fleet-api",
		metric: "go.memory.used",
		instance: "a",
		attributes: { "go.memory.type": "stack" },
		value: 10 * MB,
	},
	{
		service: "fleet-api",
		metric: "go.memory.used",
		instance: "a",
		attributes: { "go.memory.type": "other" },
		value: 90 * MB,
	},
	{
		service: "fleet-api",
		metric: "go.memory.used",
		instance: "b",
		attributes: { "go.memory.type": "stack" },
		value: 20 * MB,
	},
	{
		service: "fleet-api",
		metric: "go.memory.used",
		instance: "b",
		attributes: { "go.memory.type": "other" },
		value: 80 * MB,
	},
	{ service: "fleet-api", metric: "go.goroutine.count", instance: "a", value: 100 },
	{ service: "fleet-api", metric: "go.goroutine.count", instance: "b", value: 140 },
	// Another service's memory, to prove the service filter holds.
	{
		service: "fleet-web",
		metric: "go.memory.used",
		instance: "c",
		attributes: { "go.memory.type": "other" },
		value: 999 * MB,
	},
]
const NODE_GAUGES: ReadonlyArray<Level> = [
	{
		service: "legacy-node",
		metric: "process.runtime.nodejs.memory.heap.used",
		instance: "n1",
		value: 60 * MB,
	},
	{
		service: "legacy-node",
		metric: "process.runtime.nodejs.memory.heap.used",
		instance: "n2",
		value: 40 * MB,
	},
	// Nanoseconds: 25 ms on one instance, 5 ms on the other.
	{
		service: "legacy-node",
		metric: "process.runtime.nodejs.event_loop.lag.max",
		instance: "n1",
		value: 25_000_000,
	},
	{
		service: "legacy-node",
		metric: "process.runtime.nodejs.event_loop.lag.max",
		instance: "n2",
		value: 5_000_000,
	},
]

const ProcessRuntimeRow = Schema.Struct({
	runtimeName: Schema.String,
	runtimeVersion: Schema.String,
	sdkLanguage: Schema.String,
	spans: CH.CHNumber,
})
const decodeProcessRuntimes = decodeJsonEachRow(ProcessRuntimeRow)
const CatalogRow = Schema.Struct({ metricName: Schema.String, metricType: Schema.String })
const decodeCatalog = decodeJsonEachRow(CatalogRow)
const decodeJsonLine = Schema.decodeUnknownSync(
	Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
)

describeWithChdb("the service page's runtime series on chDB", () => {
	let root = ""
	let db: Chdb

	const runRows = (sql: string) =>
		Effect.sync(() =>
			Arr.map(
				Arr.filter(Str.split("\n")(db.query(normalizeSqlForClickHouseClient(sql))), Str.isNonEmpty),
				(line) => decodeJsonLine(line),
			),
		)
	const warehouse: QueryEngineWarehouse = {
		rawSqlQuery: (_tenant, sql) => runRows(sql),
		compiledQuery: (_tenant, compiled) =>
			runRows(compiledQueryOf(compiled).sql).pipe(
				Effect.flatMap((rows) => compiledQueryOf(compiled).decodeRows(rows).pipe(Effect.orDie)),
			),
		compiledQueryWithCapabilities: (_tenant, compile) =>
			compile(baselineWarehouseCapabilities()).pipe(
				Effect.orDie,
				Effect.flatMap((compiled) =>
					runRows(compiledQueryOf(compiled).sql).pipe(
						Effect.flatMap((rows) =>
							compiledQueryOf(compiled).decodeRows(rows).pipe(Effect.orDie),
						),
					),
				),
			),
	}
	const execute = makeQueryEngineExecute(warehouse)

	beforeAll(() => {
		root = mkdtempSync(join(tmpdir(), "maple-runtime-metrics-"))
		db = Chdb.open({ dataDir: join(root, "data"), schemaSql })
		db.exec(
			`INSERT INTO metrics_sum (OrgId, ServiceName, MetricName, ResourceAttributes, Attributes, TimeUnix, Value, AggregationTemporality, IsMonotonic) VALUES ${levelRows(GO_LEVELS, ", 2, false")}`,
		)
		db.exec(
			`INSERT INTO metrics_gauge (OrgId, ServiceName, MetricName, ResourceAttributes, Attributes, TimeUnix, Value) VALUES ${levelRows(NODE_GAUGES, "")}`,
		)
		// One delta histogram sample a minute per instance; the longest pause, 2 ms, is on `b` at minute 7.
		const pauses = Arr.flatMap(["a", "b"], (instance) =>
			Arr.map(MINUTES, (minute) => {
				const max = instance === "b" && minute === 7 ? 0.002 : 0.0004
				return `('${ORG}', 'fleet-api', 'go.memory.gc.pause.duration', ${attrs({ "service.instance.id": instance })}, '${clock(minute - 1)}', '${clock(minute)}', 3, ${max * 2}, [2, 1, 0], [0.001, 0.01], 0.0001, ${max}, 1)`
			}),
		)
		db.exec(
			`INSERT INTO metrics_histogram (OrgId, ServiceName, MetricName, ResourceAttributes, StartTimeUnix, TimeUnix, Count, Sum, BucketCounts, ExplicitBounds, Min, Max, AggregationTemporality) VALUES ${Arr.join(pauses, ", ")}`,
		)
		// fleet-api's spans name Go on two versions (a rollout); legacy-node's name nothing.
		db.exec(
			`INSERT INTO service_runtimes_hourly (OrgId, Hour, ServiceName, DeploymentEnv, RuntimeName, RuntimeVersion, ExecutableName, SdkLanguage, SdkName, SdkVersion, SpanCount) VALUES ` +
				`('${ORG}', '${clock(0)}', 'fleet-api', 'production', 'go', 'go1.25.4', '', 'go', 'opentelemetry', '1.40.0', 900), ` +
				`('${ORG}', '${clock(0)}', 'fleet-api', 'staging', 'go', 'go1.25.4', '', 'go', 'opentelemetry', '1.40.0', 100), ` +
				`('${ORG}', '${clock(0)}', 'fleet-web', 'production', 'nodejs', '22.11.0', 'node', 'nodejs', 'opentelemetry', '2.2.0', 5000), ` +
				`('org_other', '${clock(0)}', 'fleet-api', 'production', 'python', '3.13.1', '', 'python', 'opentelemetry', '1.30.0', 99999)`,
		)
	})

	afterAll(() => {
		db?.close()
		if (root) rmSync(root, { recursive: true, force: true })
	})

	const reportedRuntimes = (serviceName: string) =>
		decodeProcessRuntimes(
			db.query(
				normalizeSqlForClickHouseClient(
					CH.compileUnsafe(CH.serviceProcessRuntimesQuery(), { orgId: ORG, ...WINDOW, serviceName })
						.sql,
				),
			),
		)
	const reportedMetrics = (serviceName: string) =>
		decodeCatalog(
			db.query(
				normalizeSqlForClickHouseClient(
					CH.compileUnsafe(CH.listMetricsQuery({ serviceName, limit: 1000 }), {
						orgId: ORG,
						...WINDOW,
					}).sql,
				),
			),
		)

	// Each series' values over the window's four five-minute buckets, in the series' unit.
	const read = async (runtime: RuntimeId, serviceName: string) => {
		const series = runtimePanelSeries(runtime, reportedMetrics(serviceName))
		const values = await Effect.runPromise(
			Effect.forEach(series, (entry) => {
				const built = buildTimeseriesQuerySpec(runtimeSeriesDraft(entry, serviceName))
				expect(built.warnings).toEqual([])
				const request = Schema.decodeUnknownSync(QueryEngineExecuteRequest)({
					...WINDOW,
					query: { ...built.query, bucketSeconds: 300 },
				})
				return Effect.map(execute(tenant, request), (response) =>
					response.result.kind === "timeseries"
						? Arr.flatMap(response.result.data, (row) =>
								Arr.map(Rec.values(row.series), (value) => Num.multiply(value, entry.scale)),
							)
						: [],
				)
			}),
		)
		return Arr.map(
			Arr.zip(series, values),
			([entry, points]) => [entry.id, entry.metricName, points] as const,
		)
	}

	test("the spans' runtime is read for one service and one org, the busiest first", () => {
		expect(reportedRuntimes("fleet-api")).toEqual([
			{ runtimeName: "go", runtimeVersion: "go1.25.4", sdkLanguage: "go", spans: 1000 },
		])
		expect(serviceRuntimeIdentity(reportedRuntimes("fleet-api"), [])).toEqual({
			runtime: "go",
			version: "1.25.4",
		})
		expect(reportedRuntimes("legacy-node")).toEqual([])
	})

	test("a Go service on the current names: memory adds types and instances, the pause is the longest", async () => {
		expect(await read("go", "fleet-api")).toEqual([
			["memory", "go.memory.used", [200 * MB, 200 * MB, 200 * MB, 200 * MB]],
			["goroutines", "go.goroutine.count", [240, 240, 240, 240]],
			["gc-pause", "go.memory.gc.pause.duration", [0.0004, 0.002, 0.0004, 0.0004]],
		])
	})

	test("a Node.js service on the older names is found by its metrics, and its lag reads in seconds", async () => {
		const names = Arr.map(reportedMetrics("legacy-node"), (metric) => metric.metricName)
		expect(serviceRuntimeIdentity(reportedRuntimes("legacy-node"), names)).toEqual({
			runtime: "nodejs",
			version: "",
		})
		const series = await read("nodejs", "legacy-node")
		expect(Arr.map(series, ([id, metric]) => [id, metric])).toEqual([
			["heap", "process.runtime.nodejs.memory.heap.used"],
			["event-loop-delay", "process.runtime.nodejs.event_loop.lag.max"],
		])
		expect(series[0]?.[2]).toEqual([100 * MB, 100 * MB, 100 * MB, 100 * MB])
		Arr.forEach(series[1]?.[2] ?? [], (value) => expect(value).toBeCloseTo(0.025, 9))
		expect(series[1]?.[2]).toHaveLength(4)
	})

	test("a service that sends no runtime metrics has no series", async () => {
		expect(await read("go", "fleet-web-without-metrics")).toEqual([])
	})
})
