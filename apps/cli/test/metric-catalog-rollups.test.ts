// The metric catalog's temporality, the label rollups of every metric type, the per-signal
// resource scopes and the `metric_resources` rollup, against a real ClickHouse engine (chDB):
// rows go into the raw tables and the materialized views write what the reads return.

import { afterAll, beforeAll, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import schemaSql from "@maple/local-server/schema/local-schema.sql" with { type: "text" }
import { Chdb } from "@maple/local-server/chdb"
import { decodeJsonEachRow } from "@maple/local-server/chdb-rows"
import * as CH from "@maple/query-engine/ch"
import {
	makeWarehouseExecutor,
	normalizeSqlForClickHouseClient,
	WarehouseDriverError,
	type WarehouseSqlClient,
} from "@maple/query-engine/execution"
import {
	exploreAttributeKeys,
	exploreAttributeValues,
	metricTemporality,
	WarehouseExecutor,
} from "@maple/query-engine/observability"
import { OrgId, UserId } from "@maple/primitives"
import { DateTime, Effect, Schema, Array as Arr, Order, Record as Rec, String as Str } from "effect"
import { describeWithChdb } from "./libchdb-test-support"

const HOUR_MS = 3_600_000
const MINUTE_MS = 60_000
const ORG = "org_catalog_rollups"
const OTHER_ORG = "org_catalog_rollups_other"
/** Trace resources only: what every signal read before it had a scope of its own. */
const TRACES_ONLY_ORG = "org_catalog_rollups_traces_only"

/** On the hour, two hours ago: every row lands in one rollup hour. */
const BASE_MS = Math.floor(DateTime.nowUnsafe().epochMilliseconds / HOUR_MS) * HOUR_MS - 2 * HOUR_MS
const at = (offsetMs: number) =>
	Str.slice(0, 23)(Str.replace("T", " ")(DateTime.formatIso(DateTime.makeUnsafe(BASE_MS + offsetMs))))
const seconds = (offsetMs: number) => Str.slice(0, 19)(at(offsetMs))
const window = { startTime: seconds(-HOUR_MS), endTime: seconds(HOUR_MS) }

type Attributes = Readonly<Record<string, string>>
const quote = (value: string) => `'${value}'`
const map = (attributes: Attributes) =>
	`map(${Arr.join(
		Arr.flatMap(Rec.toEntries(attributes), ([key, value]) => [quote(key), quote(value)]),
		", ",
	)})`

type MetricTable = "metrics_sum" | "metrics_gauge" | "metrics_histogram" | "metrics_exponential_histogram"

/** The columns each metric table needs beyond the shared ones, with a datapoint's values for them. */
const POINT = {
	metrics_sum: { columns: ", Value, IsMonotonic", values: ", 1, true" },
	metrics_gauge: { columns: ", Value", values: ", 1" },
	metrics_histogram: {
		columns: ", Count, Sum, BucketCounts, ExplicitBounds",
		values: ", 1, 1, [1, 0], [0.5]",
	},
	metrics_exponential_histogram: {
		columns:
			", Count, Sum, Scale, ZeroCount, PositiveOffset, PositiveBucketCounts, NegativeOffset, NegativeBucketCounts",
		values: ", 1, 1, 0, 0, 0, [1], 0, []",
	},
} satisfies Record<MetricTable, { readonly columns: string; readonly values: string }>

interface Point {
	readonly table: MetricTable
	readonly metric: string
	readonly org?: string
	readonly service?: string
	/** OTLP `AggregationTemporality`: 1 delta, 2 cumulative. A gauge has none. */
	readonly temporality?: 0 | 1 | 2
	readonly attributes?: Attributes
	readonly resource?: Attributes
	readonly atMs?: number
	/** The no-recorded-value flag: a stale marker, not a report. */
	readonly stale?: boolean
}

const insertPoint = (db: Chdb, point: Point): void => {
	const temporality = point.table === "metrics_gauge" ? undefined : (point.temporality ?? 2)
	const time = quote(at(point.atMs ?? MINUTE_MS))
	db.exec(
		`INSERT INTO ${point.table} (OrgId, ServiceName, MetricName, Attributes, ResourceAttributes, StartTimeUnix, TimeUnix, Flags${temporality === undefined ? "" : ", AggregationTemporality"}${POINT[point.table].columns}) VALUES (${quote(point.org ?? ORG)}, ${quote(point.service ?? "api")}, ${quote(point.metric)}, ${map(point.attributes ?? {})}, ${map(point.resource ?? {})}, ${time}, ${time}, ${point.stale === true ? 1 : 0}${temporality === undefined ? "" : `, ${temporality}`}${POINT[point.table].values})`,
	)
}

const insertLog = (db: Chdb, org: string, resource: Attributes, attributes: Attributes): void =>
	db.exec(
		`INSERT INTO logs (OrgId, Timestamp, TimestampTime, ServiceName, Body, ResourceAttributes, LogAttributes) VALUES (${quote(org)}, ${quote(at(MINUTE_MS))}, ${quote(seconds(MINUTE_MS))}, 'api', 'hello', ${map(resource)}, ${map(attributes)})`,
	)

const insertSpan = (db: Chdb, org: string, resource: Attributes): void =>
	db.exec(
		`INSERT INTO traces (OrgId, Timestamp, TraceId, SpanId, ParentSpanId, SpanName, SpanKind, ServiceName, Duration, StatusCode, ResourceAttributes, SpanAttributes) VALUES (${quote(org)}, ${quote(at(MINUTE_MS))}, 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'bbbbbbbbbbbbbbbb', '', 'GET /', 'Server', 'api', 1000, 'Ok', ${map(resource)}, map())`,
	)

const decodeAny = decodeJsonEachRow(Schema.Record(Schema.String, Schema.Unknown))
const decodeCatalog = decodeJsonEachRow(
	Schema.Struct({
		metricName: Schema.String,
		metricType: Schema.String,
		temporalities: CH.CHNumber,
		temporalityUnknown: CH.CHNumber,
	}),
)
const decodeKeys = decodeJsonEachRow(Schema.Struct({ attributeKey: Schema.String, usageCount: CH.CHNumber }))
const decodeValues = decodeJsonEachRow(
	Schema.Struct({ attributeValue: Schema.String, usageCount: CH.CHNumber }),
)
const decodeMask = decodeJsonEachRow(Schema.Struct({ temporalities: CH.CHNumber }))
const decodeResources = decodeJsonEachRow(
	Schema.Struct({
		instance: Schema.String,
		bucket: Schema.String,
		samples: CH.CHNumber,
		first: Schema.String,
		last: Schema.String,
	}),
)

const sortedStrings = (values: ReadonlyArray<string>) => Arr.sort(values, Order.String)

describeWithChdb("the metric catalog and key rollups", () => {
	let root = ""
	let db: Chdb

	beforeAll(() => {
		root = mkdtempSync(join(tmpdir(), "maple-catalog-rollups-"))
		db = Chdb.open({ dataDir: join(root, "data"), schemaSql })

		// M3: one metric per temporality, and one that switched within the hour.
		insertPoint(db, { table: "metrics_sum", metric: "jobs.delta", temporality: 1 })
		insertPoint(db, { table: "metrics_sum", metric: "jobs.cumulative", temporality: 2 })
		insertPoint(db, { table: "metrics_sum", metric: "jobs.switched", temporality: 2 })
		insertPoint(db, {
			table: "metrics_sum",
			metric: "jobs.switched",
			temporality: 1,
			atMs: 2 * MINUTE_MS,
		})
		insertPoint(db, { table: "metrics_sum", metric: "jobs.undeclared", temporality: 0 })
		insertPoint(db, { table: "metrics_histogram", metric: "rpc.duration", temporality: 1 })
		insertPoint(db, { table: "metrics_exponential_histogram", metric: "rpc.size", temporality: 2 })
		insertPoint(db, { table: "metrics_gauge", metric: "queue.depth" })

		// M8: a label only a gauge, a histogram or an exponential histogram carries.
		insertPoint(db, { table: "metrics_sum", metric: "labels.sum", attributes: { "sum.only": "s" } })
		insertPoint(db, { table: "metrics_gauge", metric: "labels.gauge", attributes: { "gauge.only": "g" } })
		insertPoint(db, {
			table: "metrics_histogram",
			metric: "labels.histogram",
			attributes: { "histogram.only": "h", shared: "from-histogram" },
		})
		insertPoint(db, {
			table: "metrics_exponential_histogram",
			metric: "labels.exp",
			attributes: { "exp.only": "e", shared: "from-exp" },
		})
		insertPoint(db, {
			table: "metrics_gauge",
			metric: "labels.gauge",
			org: OTHER_ORG,
			attributes: { "other.org.only": "x" },
		})

		// R6: each signal's resources carry a key the others do not.
		insertSpan(db, ORG, { "service.name": "api", "trace.only": "t", "host.name": "span-host" })
		insertLog(
			db,
			ORG,
			{ "service.name": "api", "log.only": "l", "host.name": "log-host" },
			{ "log.attr": "a" },
		)
		insertPoint(db, {
			table: "metrics_gauge",
			metric: "resource.gauge",
			resource: { "service.name": "api", "metric.only": "m", "host.name": "metric-host" },
		})
		insertPoint(db, {
			table: "metrics_histogram",
			metric: "resource.histogram",
			resource: { "service.name": "api", "host.name": "metric-host-2" },
		})
		insertSpan(db, TRACES_ONLY_ORG, { "service.name": "api", "trace.only": "t" })

		// metric_resources: one resource reporting through three tables in one bucket, and in the next.
		const pod = { "service.name": "checkout", "service.instance.id": "pod-1", "k8s.cluster.name": "eu" }
		const report = (table: MetricTable, atMs: number, stale = false) =>
			insertPoint(db, {
				table,
				metric: `pod.${table}`,
				service: "checkout",
				resource: pod,
				atMs,
				stale,
			})
		report("metrics_sum", 11 * MINUTE_MS)
		report("metrics_gauge", 12 * MINUTE_MS)
		report("metrics_exponential_histogram", 14 * MINUTE_MS)
		report("metrics_histogram", 16 * MINUTE_MS)
		// A stale marker is no report: it does not move the last one.
		report("metrics_gauge", 19 * MINUTE_MS, true)
		// Every insert runs each view on its table, so a loaded machine outruns the 5 s hook default.
	}, 60_000)

	afterAll(() => {
		db?.close()
		if (root) rmSync(root, { recursive: true, force: true })
	})

	const jsonEachRow = (sql: string) =>
		db.query(
			Str.replace(/\s+FORMAT\s+\w+\s*$/, "\nFORMAT JSONEachRow")(normalizeSqlForClickHouseClient(sql)),
		)

	const params = (org: string) => ({ orgId: OrgId.make(org), ...window })

	const executorFor = (org: string) => {
		const client: WarehouseSqlClient = {
			sql: (statement) =>
				Effect.sync(() => ({
					data: decodeAny(db.query(normalizeSqlForClickHouseClient(statement.text))),
				})),
			insert: () =>
				Effect.fail(new WarehouseDriverError({ reason: "config", message: "read-only test" })),
		}
		return makeWarehouseExecutor({
			createClient: () => Effect.succeed(client),
			resolveRoute: () =>
				Effect.succeed({
					source: "managed" as const,
					config: {
						kind: "chdb" as const,
						url: "",
						username: "",
						password: "",
						database: "default",
					},
					clientCacheKey: "test",
				}),
		}).asExecutor({
			orgId: Schema.decodeSync(OrgId)(org),
			userId: Schema.decodeSync(UserId)("test"),
			authMode: "local" as const,
		})
	}

	const run = <A, E>(org: string, effect: Effect.Effect<A, E, WarehouseExecutor>) =>
		Effect.runPromise(effect.pipe(Effect.provideService(WarehouseExecutor, executorFor(org))))

	test("the catalog holds each metric's temporalities, both for one that switched", () => {
		const rows = decodeCatalog(
			jsonEachRow(
				CH.compileUnsafe(CH.listMetricsWithTemporalityQuery({ search: "" }), params(ORG)).sql,
			),
		)
		const masks = Rec.fromEntries(
			Arr.map(rows, (r) => [r.metricName, [r.temporalities, r.temporalityUnknown]] as const),
		)
		expect(masks["jobs.delta"]).toEqual([1, 0])
		expect(masks["jobs.cumulative"]).toEqual([2, 0])
		expect(masks["jobs.switched"]).toEqual([3, 0])
		expect(masks["rpc.duration"]).toEqual([1, 0])
		expect(masks["rpc.size"]).toEqual([2, 0])
		// A gauge has none, and a point that declared none is not guessed at.
		expect(masks["queue.depth"]).toEqual([0, 1])
		expect(masks["jobs.undeclared"]).toEqual([0, 1])
	})

	test("the plain catalog read is unchanged by the column", () => {
		const names = (sql: string) =>
			sortedStrings(
				Arr.map(
					decodeJsonEachRow(Schema.Struct({ metricName: Schema.String }))(jsonEachRow(sql)),
					(r) => r.metricName,
				),
			)
		expect(names(CH.compileUnsafe(CH.listMetricsQuery({ search: "jobs." }), params(ORG)).sql)).toEqual(
			names(CH.compileUnsafe(CH.listMetricsWithTemporalityQuery({ search: "jobs." }), params(ORG)).sql),
		)
	})

	test("a metric's raw points name its temporalities where the catalog cannot", async () => {
		const raw = (metric: string) =>
			decodeMask(
				jsonEachRow(
					CH.compileUnsafe(CH.metricTemporalityRawQuery({ metricType: "sum" }), {
						...params(ORG),
						metricName: metric,
					}).sql,
				),
			)
		expect(raw("jobs.switched")).toEqual([{ temporalities: 3 }])
		expect(raw("jobs.delta")).toEqual([{ temporalities: 1 }])

		const read = (metricName: string, metricType: "sum" | "gauge" | "histogram") =>
			run(ORG, metricTemporality({ metricName, metricType, timeRange: window }))
		expect(await read("jobs.switched", "sum")).toEqual({
			temporalities: ["delta", "cumulative"],
			source: "catalog",
		})
		expect(await read("rpc.duration", "histogram")).toEqual({
			temporalities: ["delta"],
			source: "catalog",
		})
		expect(await read("queue.depth", "gauge")).toEqual({ temporalities: [], source: "catalog" })

		// An hour written before the column: its catalog row names no temporality, as after the
		// migration. The raw points of that hour still do, and a later hour's row adds its own.
		insertPoint(db, { table: "metrics_sum", metric: "jobs.old", temporality: 2, atMs: -30 * MINUTE_MS })
		db.exec(
			`ALTER TABLE metric_catalog DELETE WHERE OrgId = ${quote(ORG)} AND MetricName = 'jobs.old' SETTINGS mutations_sync = 2`,
		)
		db.exec(
			`INSERT INTO metric_catalog (OrgId, Hour, MetricType, ServiceName, MetricName, MetricDescription, MetricUnit, IsMonotonic, DataPointCount, FirstSeen, LastSeen) VALUES (${quote(ORG)}, ${quote(seconds(-HOUR_MS))}, 'sum', 'api', 'jobs.old', '', '', 1, 1, ${quote(seconds(-30 * MINUTE_MS))}, ${quote(seconds(-30 * MINUTE_MS))})`,
		)
		expect(await read("jobs.old", "sum")).toEqual({ temporalities: ["cumulative"], source: "raw" })
		insertPoint(db, { table: "metrics_sum", metric: "jobs.old", temporality: 1, atMs: 5 * MINUTE_MS })
		expect(await read("jobs.old", "sum")).toEqual({
			temporalities: ["delta", "cumulative"],
			source: "raw",
		})
	})

	test("label keys and values come from every metric type, per org", () => {
		const keys = (org: string) =>
			Arr.map(
				decodeKeys(
					jsonEachRow(
						CH.compileUnsafe(CH.attributeKeysQuery({ scope: "metric", limit: 100 }), params(org))
							.sql,
					),
				),
				(r) => r.attributeKey,
			)
		expect(sortedStrings(keys(ORG))).toEqual([
			"exp.only",
			"gauge.only",
			"histogram.only",
			"shared",
			"sum.only",
		])
		expect(keys(OTHER_ORG)).toEqual(["other.org.only"])

		const values = (attributeKey: string) =>
			sortedStrings(
				Arr.map(
					decodeValues(
						jsonEachRow(
							CH.compileUnsafe(CH.metricAttributeValuesQuery({ attributeKey }), params(ORG))
								.sql,
						),
					),
					(r) => r.attributeValue,
				),
			)
		expect(values("gauge.only")).toEqual(["g"])
		expect(values("histogram.only")).toEqual(["h"])
		expect(values("exp.only")).toEqual(["e"])
		expect(values("shared")).toEqual(["from-exp", "from-histogram"])
	})

	test("resource keys and values are read per signal", async () => {
		const keys = (source: "traces" | "logs" | "metrics", org = ORG) =>
			run(org, exploreAttributeKeys({ source, scope: "resource", timeRange: window })).then((rows) =>
				sortedStrings(Arr.map(rows, (r) => r.key)),
			)
		expect(await keys("traces")).toEqual(["host.name", "service.name", "trace.only"])
		expect(await keys("logs")).toEqual(["host.name", "log.only", "service.name"])
		// Folded from metric_resources, so every metric table's resources are in.
		expect(await keys("metrics")).toEqual([
			"host.name",
			"k8s.cluster.name",
			"metric.only",
			"service.instance.id",
			"service.name",
		])

		const values = (source: "traces" | "logs" | "metrics", org = ORG) =>
			run(
				org,
				exploreAttributeValues({ source, scope: "resource", key: "host.name", timeRange: window }),
			).then((rows) => sortedStrings(Arr.map(rows, (r) => r.value)))
		expect(await values("traces")).toEqual(["span-host"])
		expect(await values("logs")).toEqual(["log-host"])
		expect(await values("metrics")).toEqual(["metric-host", "metric-host-2"])

		// A log attribute is not a resource attribute, and the reverse.
		const logKeys = await run(ORG, exploreAttributeKeys({ source: "logs", timeRange: window }))
		expect(Arr.map(logKeys, (r) => r.key)).toEqual(["log.attr"])
	})

	test("a signal with no resource rows of its own in the window reads the trace-fed scope", async () => {
		// Hours from before the per-signal scopes, or a cluster without the migration.
		const keys = (source: "logs" | "metrics") =>
			run(TRACES_ONLY_ORG, exploreAttributeKeys({ source, scope: "resource", timeRange: window })).then(
				(rows) => sortedStrings(Arr.map(rows, (r) => r.key)),
			)
		expect(await keys("logs")).toEqual(["service.name", "trace.only"])
		expect(await keys("metrics")).toEqual(["service.name", "trace.only"])
		const direct = decodeValues(
			jsonEachRow(
				CH.compileUnsafe(
					CH.resourceAttributeValuesQuery({ attributeKey: "trace.only", signal: "logs" }),
					params(TRACES_ONLY_ORG),
				).sql,
			),
		)
		expect(Arr.map(direct, (r) => r.attributeValue)).toEqual(["t"])
	})

	test("metric_resources holds a resource's first and last report per five minutes, from every table", () => {
		const rows = decodeResources(
			db.query(
				`SELECT ResourceAttributes['service.instance.id'] AS instance, toString(Bucket) AS bucket, sum(Samples) AS samples, toString(min(FirstSeen)) AS first, toString(max(LastSeen)) AS last FROM metric_resources WHERE OrgId = ${quote(ORG)} AND ServiceName = 'checkout' GROUP BY instance, bucket ORDER BY bucket FORMAT JSONEachRow`,
			),
		)
		const nanos = (offsetMs: number) => `${at(offsetMs)}000000`
		expect(rows).toEqual([
			{
				instance: "pod-1",
				bucket: seconds(10 * MINUTE_MS),
				samples: 3,
				first: nanos(11 * MINUTE_MS),
				last: nanos(14 * MINUTE_MS),
			},
			// The stale marker at 0:19 is no report.
			{
				instance: "pod-1",
				bucket: seconds(15 * MINUTE_MS),
				samples: 1,
				first: nanos(16 * MINUTE_MS),
				last: nanos(16 * MINUTE_MS),
			},
		])
	})
})
