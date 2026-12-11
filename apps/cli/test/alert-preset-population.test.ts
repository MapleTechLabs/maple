// The preset alert signals (error rate, throughput, latency, apdex) measure a service's entry
// spans: Server and Consumer kinds plus parentless spans. Run on the real ClickHouse engine (chDB)
// through the scheduler's evaluator and the preview's series call, on a service with no Server span.

import { afterAll, beforeAll, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { baselineWarehouseCapabilities } from "@maple/query-engine"
import { compiledQueryOf, normalizeSqlForClickHouseClient } from "@maple/query-engine/execution"
import {
	makeQueryEngineEvaluate,
	makeQueryEngineEvaluateSeries,
	type QueryEngineWarehouse,
} from "@maple/query-engine/runtime"
import schemaSql from "@maple/local-server/schema/local-schema.sql" with { type: "text" }
import { Chdb } from "@maple/local-server/chdb"
import { OrgId } from "@maple/domain"
import { QuerySpec } from "@maple/domain/query-engine"
import { Array as Arr, Effect, Record as Rec, Schema, String as Str } from "effect"
import { describeWithChdb } from "./libchdb-test-support"

const ORG = "org_alert_population"
const tenant = { orgId: Schema.decodeSync(OrgId)(ORG) }

// Now-relative so the tables' TTL keeps the rows; one whole hour, two hours back.
const HOUR_MS = 3_600_000
const START_MS = Math.floor(Date.now() / HOUR_MS) * HOUR_MS - 2 * HOUR_MS
const chDateTime = (ms: number): string => Str.slice(0, 19)(Str.replace("T", " ")(new Date(ms).toISOString()))

interface SpanSeed {
	readonly org?: string
	readonly service: string
	readonly kind: "Server" | "Consumer" | "Internal" | "Client" | "Producer"
	readonly parent: string
	readonly status: "Ok" | "Error"
	readonly queue?: string
}

const seeds: ReadonlyArray<SpanSeed> = [
	// A queue worker: Consumer spans whose parent is the producer in another service.
	{ service: "billing-worker", kind: "Consumer", parent: "producer-1", status: "Error", queue: "invoices" },
	{ service: "billing-worker", kind: "Consumer", parent: "producer-2", status: "Ok", queue: "invoices" },
	{ service: "billing-worker", kind: "Consumer", parent: "producer-3", status: "Error", queue: "refunds" },
	// A cron job: a parentless Internal span, the root of its own trace.
	{ service: "billing-worker", kind: "Internal", parent: "", status: "Error" },
	{ service: "billing-worker", kind: "Internal", parent: "", status: "Ok" },
	// Work inside a job: children of an entry span, never counted on their own.
	{ service: "billing-worker", kind: "Internal", parent: "s0", status: "Error" },
	{ service: "billing-worker", kind: "Client", parent: "s0", status: "Error" },
	{ service: "billing-worker", kind: "Producer", parent: "s3", status: "Error" },
	// A job that continues another service's trace as Internal. No stored column says its parent
	// is remote, so it reads as in-process work; it must emit Consumer to count.
	{ service: "billing-worker", kind: "Internal", parent: "producer-4", status: "Error" },
	// Another service and another org, to prove the filters hold.
	{ service: "api", kind: "Server", parent: "", status: "Ok" },
	{ org: "org_other", service: "billing-worker", kind: "Consumer", parent: "x", status: "Error" },
]

const row = (seed: SpanSeed, index: number) => {
	const attributes =
		seed.queue === undefined ? "map()" : `map('messaging.destination.name', '${seed.queue}')`
	return `('${seed.org ?? ORG}', '${chDateTime(START_MS + 60_000 * (index + 1))}', 't${index}', 's${index}', '${seed.parent}', 'job', '${seed.kind}', '${seed.service}', '${seed.status}', 1000000, map(), ${attributes})`
}

const decodeSpec = Schema.decodeUnknownSync(QuerySpec)
const decodeJsonLine = Schema.decodeUnknownSync(
	Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
)

// The spec `compileRulePlan` stores for a preset signal on one service (see AlertRuleModel.test.ts).
const presetSpec = (metric: string, bucketSeconds: number, extra: Record<string, unknown> = {}) =>
	decodeSpec({
		kind: "timeseries",
		source: "traces",
		metric,
		groupBy: ["none"],
		bucketSeconds,
		filters: { serviceName: "billing-worker", rootSpansOnly: true },
		...extra,
	})

// One-minute, five-minute and one-hour alert windows: each lands on a different rollup route.
const WINDOW_BUCKETS = [60, 300, 3600] as const

describeWithChdb("preset alert signals count a service's entry spans on chDB", () => {
	let root: string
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
	const evaluate = makeQueryEngineEvaluate(warehouse)
	const evaluateSeries = makeQueryEngineEvaluateSeries(warehouse)

	const range = {
		startTime: chDateTime(START_MS),
		endTime: chDateTime(START_MS + HOUR_MS - 1000),
	}
	const request = (query: QuerySpec) => ({
		...range,
		source: { kind: "spec" as const, query },
		reducer: "identity" as const,
		sampleCountStrategy: "trace_count" as const,
	})
	const fires = (query: QuerySpec) => Effect.runPromise(evaluate(tenant, request(query)))
	const previews = (query: QuerySpec) => Effect.runPromise(evaluateSeries(tenant, request(query)))

	beforeAll(() => {
		root = mkdtempSync(join(tmpdir(), "maple-alert-population-"))
		db = Chdb.open({ dataDir: join(root, "data"), schemaSql })
		db.exec(
			`INSERT INTO traces (OrgId, Timestamp, TraceId, SpanId, ParentSpanId, SpanName, SpanKind, ServiceName, StatusCode, Duration, ResourceAttributes, SpanAttributes) VALUES ${Arr.join(Arr.map(seeds, row), ", ")}`,
		)
	})

	afterAll(() => {
		db?.close()
		if (root) rmSync(root, { recursive: true, force: true })
	})

	test.each(WINDOW_BUCKETS)(
		"error rate counts worker and cron failures with no Server span (%is buckets)",
		async (bucketSeconds) => {
			// Five entry spans (three Consumer, two parentless), three failed; the four children are out.
			expect(await fires(presetSpec("error_rate", bucketSeconds))).toEqual([
				{ groupKey: "all", value: 0.6, sampleCount: 5, hasData: true },
			])
		},
	)

	test.each(WINDOW_BUCKETS)(
		"throughput counts the same five entry spans (%is buckets)",
		async (bucketSeconds) => {
			expect(await fires(presetSpec("count", bucketSeconds))).toEqual([
				{ groupKey: "all", value: 5, sampleCount: 5, hasData: true },
			])
		},
	)

	test.each(WINDOW_BUCKETS)(
		"the preview series reads the population the evaluator fires on (%is buckets)",
		async (bucketSeconds) => {
			const [fired] = await fires(presetSpec("count", bucketSeconds))
			const series = await previews(presetSpec("count", bucketSeconds))
			expect(Arr.reduce(series, 0, (sum, point) => sum + point.sampleCount)).toBe(
				fired?.sampleCount ?? -1,
			)
			expect(Arr.reduce(series, 0, (sum, point) => sum + (point.value ?? 0))).toBe(fired?.value ?? -1)
		},
	)

	// The five built-in signals and the value each reads off the five entry spans (1 ms each).
	test.each([
		["error_rate", 0.6],
		["count", 5],
		["p95_duration", 1],
		["p99_duration", 1],
		// A failed span is never satisfied: two of the five are Ok.
		["apdex", 0.4],
	] as const)("the %s preset samples the five entry spans", async (metric, value) => {
		const extra = metric === "apdex" ? { apdexThresholdMs: 500 } : {}
		const [fired] = await fires(presetSpec(metric, 300, extra))
		expect(fired?.sampleCount).toBe(5)
		expect(fired?.value).toBeCloseTo(value, 9)
	})

	test("a grouped rule reads entry spans on the raw table too", async () => {
		const grouped = presetSpec("error_rate", 300, {
			groupBy: ["attribute"],
			filters: {
				serviceName: "billing-worker",
				rootSpansOnly: true,
				groupByAttributeKeys: ["messaging.destination.name"],
			},
		})
		const byGroup = Rec.fromEntries(
			Arr.map(await fires(grouped), (entry) => [entry.groupKey, [entry.value, entry.sampleCount]]),
		)
		expect(byGroup.invoices).toEqual([0.5, 2])
		expect(byGroup.refunds).toEqual([1, 1])
	})
})
