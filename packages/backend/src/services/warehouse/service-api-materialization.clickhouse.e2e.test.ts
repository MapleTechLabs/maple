// SAFETY-FILE: JSON in this test is emitted by ClickHouse before its fields are asserted.
// HTTP server spans on the real migration chain must land in migration 0048's measures and
// in `service_endpoint_details_hourly`, its backfill must rebuild what the view wrote, and the
// service API tab's queries must read them back: Server spans only, raw edge and rollup alike.

import { floor } from "@maple/math"
import { afterAll, assert, beforeAll, describe, it } from "@effect/vitest"
import { isBackfill, migrations, renderStatementFull } from "@maple/domain/clickhouse"
import * as CH from "@maple/query-engine/ch"
import { DateTime, Number as Num, Array as Arr, Option, Order, Record as Rec, String as Str } from "effect"
import {
	applyRealMigrations,
	clickhouseE2eEnabled,
	clickhouseExec,
	uniqueDatabase,
} from "../../testing/clickhouse-e2e-support"
import { OrgId } from "@maple/primitives"

const database = uniqueDatabase("maple_service_api_e2e")
const ORG_ID = OrgId.make("org_service_api_e2e")

const MINUTE = 60_000
const HOUR = 3_600_000
// Anchored to now: `traces` carries a 30-day TTL enforced at insert.
const T0 = floor((DateTime.nowUnsafe().epochMilliseconds - 3 * HOUR) / MINUTE) * MINUTE
const WINDOW_START = T0 + 30_000
// Two whole hours after the window's first hour: read from the hourly tier.
const INTERIOR = floor(T0 / HOUR) * HOUR + 2 * HOUR + 10 * MINUTE
const chDateTime = (epochMs: number): string =>
	Str.slice(0, 19)(Str.replace("T", " ")(DateTime.formatIso(DateTime.makeUnsafe(epochMs))))
const chDateTime64 = (epochMs: number): string =>
	Str.slice(0, 23)(Str.replace("T", " ")(DateTime.formatIso(DateTime.makeUnsafe(epochMs))))

interface SeedSpan {
	readonly traceId: string
	readonly at: number
	readonly kind?: string
	readonly name?: string
	readonly durationMs: number
	readonly attributes: Record<string, string>
	readonly service?: string
	readonly status?: "Unset" | "Error"
}

const server = (
	traceId: string,
	offsetSeconds: number,
	status: string,
	durationMs: number,
	extra: Record<string, string> = {},
): SeedSpan => ({
	traceId,
	at: INTERIOR + offsetSeconds * 1000,
	durationMs,
	attributes: { "http.route": "/orders", "http.response.status_code": status, ...extra },
})

const SPANS: ReadonlyArray<SeedSpan> = [
	server("t200a", 1, "200", 10, { "http.request.body.size": "100", "user_agent.original": "curl/8" }),
	server("t200b", 2, "200", 20, { "http.request.body.size": "300", "user_agent.original": "curl/8" }),
	server("t402", 3, "402", 12, { "error.type": "PaymentRequired", "user_agent.original": "Mozilla" }),
	// Legacy attribute spellings: `http.status_code` and `http.user_agent`.
	{
		traceId: "t401",
		at: INTERIOR + 4000,
		durationMs: 15,
		attributes: { "http.route": "/orders", "http.status_code": "401", "http.user_agent": "Mozilla" },
	},
	server("t503", 5, "503", 900, { "error.type": "UpstreamTimeout", "http.request.body.size": "50" }),
	// An outbound call normalizes to the same name; its status is not this endpoint's.
	{
		traceId: "tclient",
		at: INTERIOR + 6000,
		kind: "Client",
		name: "GET",
		durationMs: 5,
		attributes: { "url.path": "/orders", "http.response.status_code": "500" },
	},
	// Inside the window's partial first minute: only the raw edge can count it.
	{
		traceId: "tedge",
		at: T0 + 40_000,
		durationMs: 30,
		attributes: { "http.route": "/orders", "http.response.status_code": "500" },
	},
]

/**
 * Internal spans of a second service for the top-operations parity check: several
 * names, errors, and an edge-minute span. Not Server spans, so the 0048 rollups
 * asserted below never see them.
 */
const worker = (
	name: string,
	at: number,
	durationMs: number,
	status: "Unset" | "Error" = "Unset",
): SeedSpan => ({
	traceId: `w-${name}-${at}`,
	at,
	kind: "Internal",
	name,
	durationMs,
	attributes: {},
	service: "worker",
	status,
})
const WORKER_SPANS: ReadonlyArray<SeedSpan> = [
	worker("process", INTERIOR + 1000, 40),
	worker("process", INTERIOR + 2000, 60, "Error"),
	worker("process", INTERIOR + 3000, 80),
	worker("flush", INTERIOR + 4000, 5),
	worker("flush", T0 + 45_000, 7, "Error"),
	// One duration on both tiers, so every quantile is exact on raw spans and t-digest alike.
	// Four spans: no metric ties with the others (count 4/3/2, avg 60/20/6, errors 1/2, 1/3, 0).
	worker("heartbeat", INTERIOR + 5000, 20),
	worker("heartbeat", INTERIOR + 6000, 20),
	worker("heartbeat", INTERIOR + 7000, 20),
	worker("heartbeat", T0 + 50_000, 20),
]

const insert = (spans: ReadonlyArray<SeedSpan>) =>
	clickhouseExec(
		`INSERT INTO traces
		 (OrgId, Timestamp, TraceId, SpanId, ParentSpanId, SpanName, SpanKind, ServiceName, Duration, StatusCode, StatusMessage, SampleRate, SpanAttributes, ResourceAttributes)
		 VALUES\n${Arr.join(
				Arr.map(spans, (span) => {
					const attributes = Arr.join(
						Arr.map(Rec.toEntries(span.attributes), ([key, value]) => `'${key}', '${value}'`),
						", ",
					)
					return `('${ORG_ID}', '${chDateTime64(span.at)}', '${span.traceId}', 's-${span.traceId}', '', '${span.name ?? "http.server GET"}', '${span.kind ?? "Server"}', '${span.service ?? "api"}', ${span.durationMs * 1_000_000}, '${span.status ?? "Unset"}', '', 1, map(${attributes}), map('service.name', '${span.service ?? "api"}'))`
				}),
				"\n,",
			)}`,
		database,
	)

const runJson = async (sql: string): Promise<ReadonlyArray<Record<string, unknown>>> => {
	const body = await clickhouseExec(`${sql} FORMAT JSON`, database, {
		output_format_json_quote_64bit_integers: "0",
	})
	return (JSON.parse(body) as { readonly data?: ReadonlyArray<Record<string, unknown>> }).data ?? []
}

const window = {
	orgId: ORG_ID,
	startTime: chDateTime(WINDOW_START),
	endTime: chDateTime(DateTime.nowUnsafe().epochMilliseconds),
}
const read = (compiled: { readonly sql: string }) =>
	runJson(Str.replace(/\s*FORMAT JSON\s*$/, "")(compiled.sql))

const pick = (row: Record<string, unknown> | undefined, keys: ReadonlyArray<string>) =>
	Rec.fromEntries(Arr.map(keys, (key): readonly [string, unknown] => [key, row?.[key]]))

const HTTP_KEYS = [
	"spanCount",
	"httpClassifiedSpanCount",
	"httpStatusCount",
	"http4xxCount",
	"http5xxCount",
	"requestBodyBytes",
	"requestBodyCount",
]

const detailsRows = () =>
	runJson(
		`SELECT SpanName, HttpStatusCode, ErrorType, sum(SpanCount) AS spans, sum(BodyCount) AS bodies,
		        max(BodySizeMax) AS maxBody, argMaxMerge(SlowestTraceId) AS slowest,
		        argMaxMerge(SlowestBodySize) AS slowestBody
		 FROM service_endpoint_details_hourly WHERE OrgId = '${ORG_ID}'
		 GROUP BY SpanName, HttpStatusCode, ErrorType ORDER BY HttpStatusCode`,
	)

describe.skipIf(!clickhouseE2eEnabled)("service API tab: migration 0048 rollups and reads", () => {
	beforeAll(async () => {
		await clickhouseExec(`CREATE DATABASE ${database}`)
		await applyRealMigrations(database)
		await insert(SPANS)
		await insert(WORKER_SPANS)
	}, 180_000)

	afterAll(async () => {
		await clickhouseExec(`DROP DATABASE IF EXISTS ${database}`)
	}, 30_000)

	// The rollup route must rank exactly what raw spans rank, the edge-minute span included.
	it("ranks top operations off the operation rollups as off raw spans", async () => {
		const ranked = (rows: ReadonlyArray<Record<string, unknown>>) =>
			Arr.sort(
				Arr.map(
					rows,
					(row) => [String(row.name), Num.round(Number(row.value) * 1e6, 0) / 1e6] as const,
				),
				Order.mapInput(Order.String, ([name]: readonly [string, number]) => name),
			)
		await Promise.all(
			Arr.map(["count", "avg_duration", "error_rate"] as const, async (metric) => {
				const rollup = await read(
					CH.compileUnsafe(
						CH.topOperationsRollupQuery({ metric, serviceName: "worker", limit: 50 }),
						window,
					),
				)
				const raw = await read(
					CH.compileUnsafe(CH.topOperationsQuery({ metric, limit: 50 }), {
						...window,
						serviceName: "worker",
					}),
				)
				// Two operations, errors on both, one only in the raw edge minute.
				assert.lengthOf(rollup, 3, metric)
				assert.deepStrictEqual(ranked(rollup), ranked(raw), metric)
				assert.deepStrictEqual(
					Arr.map(rollup, (row) => row.name),
					Arr.map(raw, (row) => row.name),
					`${metric} ranking`,
				)
			}),
		)
	})

	it("reads top-operation quantiles off the rollups as off raw spans", async () => {
		const heartbeat = (rows: ReadonlyArray<Record<string, unknown>>) =>
			Number(Arr.findFirst(rows, (row) => row.name === "heartbeat").pipe(Option.getOrThrow).value)
		await Promise.all(
			Arr.map(["p50_duration", "p95_duration", "p99_duration"] as const, async (metric) => {
				const rollup = await read(
					CH.compileUnsafe(
						CH.topOperationsRollupQuery({ metric, serviceName: "worker", limit: 50 }),
						window,
					),
				)
				const raw = await read(
					CH.compileUnsafe(CH.topOperationsQuery({ metric, limit: 50 }), {
						...window,
						serviceName: "worker",
					}),
				)
				assert.closeTo(heartbeat(rollup), 20, 1e-6, metric)
				assert.closeTo(heartbeat(raw), 20, 1e-6, metric)
			}),
		)
	})

	it("rolls up server spans per status code and error.type", async () => {
		assert.deepStrictEqual(await detailsRows(), [
			{
				SpanName: "GET /orders",
				HttpStatusCode: "200",
				ErrorType: "",
				spans: 2,
				bodies: 2,
				maxBody: 300,
				slowest: "t200b",
				slowestBody: 300,
			},
			{
				SpanName: "GET /orders",
				HttpStatusCode: "401",
				ErrorType: "",
				spans: 1,
				bodies: 0,
				maxBody: 0,
				slowest: "t401",
				slowestBody: -1,
			},
			{
				SpanName: "GET /orders",
				HttpStatusCode: "402",
				ErrorType: "PaymentRequired",
				spans: 1,
				bodies: 0,
				maxBody: 0,
				slowest: "t402",
				slowestBody: -1,
			},
			{
				SpanName: "GET /orders",
				HttpStatusCode: "500",
				ErrorType: "",
				spans: 1,
				bodies: 0,
				maxBody: 0,
				slowest: "tedge",
				slowestBody: -1,
			},
			{
				SpanName: "GET /orders",
				HttpStatusCode: "503",
				ErrorType: "UpstreamTimeout",
				spans: 1,
				bodies: 1,
				maxBody: 50,
				slowest: "t503",
				slowestBody: 50,
			},
		])
	})

	it("rebuilds the same rollup from the migration's backfill", async () => {
		const before = await detailsRows()
		const backfillMigrations = Arr.filter(migrations, (migration) => migration.version === 48)
		const backfill = Arr.flatMap(backfillMigrations, (migration) =>
			Arr.filter(migration.statements, isBackfill),
		)
		assert.strictEqual(backfill.length, 1)
		await clickhouseExec("TRUNCATE TABLE service_endpoint_details_hourly", database)
		for (const statement of backfill)
			await clickhouseExec(renderStatementFull(statement, database), database)
		assert.deepStrictEqual(await detailsRows(), before)
	})

	it("counts HTTP measures on server spans only, raw edge included", async () => {
		const [totals] = await read(
			CH.compileUnsafe(CH.serviceApiTotalsQuery({ serviceName: "api" }), window),
		)
		assert.deepStrictEqual(pick(totals, HTTP_KEYS), {
			spanCount: 7,
			httpClassifiedSpanCount: 7,
			httpStatusCount: 6,
			http4xxCount: 2,
			http5xxCount: 2,
			requestBodyBytes: 450,
			requestBodyCount: 3,
		})
		const [raw] = await read(
			CH.compileUnsafe(CH.serviceApiTotalsQuery({ serviceName: "api", tiers: "raw" }), window),
		)
		assert.deepStrictEqual(pick(raw, HTTP_KEYS), pick(totals, HTTP_KEYS))
		assert.isAbove(Number(totals?.p99DurationMs), 100)
	})

	it("carries the measures on the per-endpoint rows", async () => {
		const rows = await read(
			CH.compileUnsafe(CH.serviceEndpointsSummaryQuery({ serviceName: "api" }), window),
		)
		assert.strictEqual(rows.length, 1)
		assert.deepStrictEqual(pick(rows[0], ["spanName", ...HTTP_KEYS]), {
			spanName: "GET /orders",
			spanCount: 7,
			httpClassifiedSpanCount: 7,
			httpStatusCount: 6,
			http4xxCount: 2,
			http5xxCount: 2,
			requestBodyBytes: 450,
			requestBodyCount: 3,
		})
	})

	it("buckets the merged and the per-endpoint series alike", async () => {
		const keys = ["spanName", "httpStatusCount", "http4xxCount", "http5xxCount", "requestBodyBytes"]
		const params = { ...window, bucketSeconds: 3600 }
		const merged = await read(
			CH.compileUnsafe(
				CH.serviceApiTimeseriesQuery({ serviceName: "api", bucketSeconds: 3600 }),
				params,
			),
		)
		const perEndpoint = await read(
			CH.compileUnsafe(
				CH.serviceApiTimeseriesQuery({
					serviceName: "api",
					bucketSeconds: 3600,
					spanNames: ["GET /orders"],
				}),
				params,
			),
		)
		const interiorBucket = chDateTime(floor(INTERIOR / HOUR) * HOUR)
		const at = (rows: ReadonlyArray<Record<string, unknown>>) =>
			pick(Option.getOrUndefined(Arr.findFirst(rows, (row) => row.bucket === interiorBucket)), keys)
		assert.deepStrictEqual(at(merged), {
			spanName: "",
			httpStatusCount: 5,
			http4xxCount: 2,
			http5xxCount: 1,
			requestBodyBytes: 450,
		})
		assert.deepStrictEqual(at(perEndpoint), { ...at(merged), spanName: "GET /orders" })
	})

	it("breaks the endpoint down by status code and error.type", async () => {
		const rows = await read(
			CH.compileUnsafe(
				CH.serviceEndpointStatusBreakdownQuery({ serviceName: "api", spanName: "GET /orders" }),
				window,
			),
		)
		assert.deepStrictEqual(
			Arr.map(rows, (row) => [row.httpStatusCode, row.errorType, row.spanCount]),
			[
				["200", "", 2],
				["401", "", 1],
				["402", "PaymentRequired", 1],
				["500", "", 1],
				["503", "UpstreamTimeout", 1],
			],
		)
	})

	it("reads the distributions, user agents and slowest requests", async () => {
		const [distribution] = await read(
			CH.compileUnsafe(
				CH.serviceEndpointDistributionQuery({ serviceName: "api", spanName: "GET /orders" }),
				window,
			),
		)
		assert.strictEqual(distribution?.spanCount, 6)
		assert.strictEqual(distribution?.bodyCount, 3)
		assert.strictEqual(distribution?.bodyMaxBytes, 300)
		const levels = distribution?.latencyQuantilesMs
		assert.strictEqual(
			Arr.isArray(levels) ? levels.length : -1,
			CH.ENDPOINT_LATENCY_QUANTILE_LEVELS.length,
		)
		const agents = distribution?.userAgents
		assert.deepStrictEqual(
			Arr.isArray(agents)
				? Arr.sort(
						agents,
						Order.mapInput(Order.String, (agent: unknown) => String(agent)),
					)
				: agents,
			["Mozilla", "curl/8"],
		)
		assert.deepStrictEqual(distribution?.userAgentCounts, [2, 2])

		const slowest = await read(
			CH.compileUnsafe(
				CH.serviceEndpointSlowestQuery({ serviceName: "api", spanName: "GET /orders" }),
				window,
			),
		)
		assert.deepStrictEqual(
			Arr.map(slowest.slice(0, 2), (row) => [
				row.traceId,
				row.httpStatusCode,
				row.durationMs,
				row.bodyBytes,
			]),
			[
				["t503", "503", 900, 50],
				["tedge", "500", 30, -1],
			],
		)
		assert.strictEqual(slowest[0]?.timestamp, chDateTime64(INTERIOR + 5000))
	})
})
