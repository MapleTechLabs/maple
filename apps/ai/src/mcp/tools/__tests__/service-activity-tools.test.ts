import { afterAll, beforeAll, describe, expect, it } from "@effect/vitest"
import { TestClock } from "effect/testing"
import { vi } from "vitest"
import { DeploymentNotFoundError, DeploymentStorageError, DeploymentsDisabledError } from "@maple/domain/http"
import { DeploymentsService } from "@maple/backend/services/deployments/DeploymentsService"
import { OrganizationFeatureFlagsService } from "@maple/backend/services/org/OrganizationFeatureFlagsService"
import { Effect, Option, Schema, Array as Arr, String as Str } from "effect"
import {
	DbQueryVolumeOutput,
	IngestFreshnessOutput,
	IngestUsageOutput,
	GetServiceTopOperationsOutput,
	RouteUsageOutput,
	ServiceDeploymentsOutput,
} from "@maple/domain/mcp-outputs"
import { canonicalDbSystemSql, DB_SYSTEM_ATTR_SQL } from "@maple/domain/tinybird/db-query-shape-sql"
import { freshnessRow } from "@maple/query-engine/observability"
import type { McpToolResult } from "../types"
import { installFakeWarehouse, restoreWarehouse, type FixtureRule } from "../../__evals__/fake-warehouse"
import { makeEvalRuntime, markdown, runToolDirect, type EvalRuntime } from "../../__evals__/eval-runtime"

const END = "2026-10-01 12:00:00"
const sqlSeen: string[] = []

// Each tool reads one distinctive table; the probe and history unions of ingest_freshness differ by table.
const fixtures: FixtureRule[] = [
	{
		match: (sql) => (Str.includes("totalSizeBytes")(sql) ? (sqlSeen.push(sql), true) : false),
		rows: [
			{
				serviceName: "api",
				totalLogCount: "10",
				totalLogSizeBytes: "1000",
				totalTraceCount: "200",
				totalTraceSizeBytes: "20000",
				totalSumMetricCount: "5",
				totalSumMetricSizeBytes: "50",
				totalGaugeMetricCount: "5",
				totalGaugeMetricSizeBytes: "50",
				totalHistogramMetricCount: "0",
				totalHistogramMetricSizeBytes: "0",
				totalExpHistogramMetricCount: "0",
				totalExpHistogramMetricSizeBytes: "0",
				totalSizeBytes: "21100",
			},
			{
				serviceName: "web",
				totalLogCount: "1",
				totalLogSizeBytes: "100",
				totalTraceCount: "20",
				totalTraceSizeBytes: "2000",
				totalSumMetricCount: "0",
				totalSumMetricSizeBytes: "0",
				totalGaugeMetricCount: "0",
				totalGaugeMetricSizeBytes: "0",
				totalHistogramMetricCount: "0",
				totalHistogramMetricSizeBytes: "0",
				totalExpHistogramMetricCount: "0",
				totalExpHistogramMetricSizeBytes: "0",
				totalSizeBytes: "2100",
			},
		],
	},
	{
		match: (sql) =>
			Str.includes("service_map_db_query_shapes_hourly")(sql) ? (sqlSeen.push(sql), true) : false,
		rows: [
			{
				serviceName: "api",
				dbSystem: "postgresql",
				dbNamespace: "maple",
				queryLabel: "SELECT * FROM users WHERE id = ?",
				queryCount: "900",
				estimatedQueryCount: 900,
				errorCount: "9",
				avgDurationMs: 2.5,
				p95DurationMs: 8,
				lastSeen: "2026-10-01 11:59:00",
			},
		],
	},
	{
		match: (sql) => (Str.includes("AS commitSha")(sql) ? (sqlSeen.push(sql), true) : false),
		rows: (sql) => {
			const isPayment = Str.includes("'payment'")(sql)
			const serviceName = isPayment ? "payment" : "api"
			return [
				{
					serviceName,
					environment: "production",
					serviceVersion: isPayment ? "3.2.0" : "",
					live: 1,
					comparisonIssue: "",
					commitSha: isPayment ? "" : "bbbbbbbbbbbbbbbbbbbb",
					firstSeen: "2026-10-01 09:00:00",
					lastSeen: "2026-10-01 11:59:00",
					spanCount: "1000",
					errorCount: "50",
					p50LatencyMs: 10,
					p95LatencyMs: 120,
					p99LatencyMs: 300,
					apdexSatisfiedCount: 900,
					apdexToleratingCount: 50,
				},
				{
					serviceName,
					environment: "production",
					serviceVersion: isPayment ? "3.1.0" : "",
					live: 0,
					comparisonIssue: "",
					commitSha: isPayment ? "" : "aaaaaaaaaaaaaaaaaaaa",
					firstSeen: "2026-09-28 09:00:00",
					lastSeen: "2026-10-01 09:05:00",
					spanCount: 4000,
					errorCount: 40,
					p50LatencyMs: 9,
					p95LatencyMs: 80,
					p99LatencyMs: 200,
					apdexSatisfiedCount: 3900,
					apdexToleratingCount: 50,
				},
			]
		},
	},
	{
		match: (sql) => (Str.includes("route_windows")(sql) ? (sqlSeen.push(sql), true) : false),
		rows: [
			{
				serviceName: "api",
				spanName: "GET /v1/users/{id}",
				spanCount: "200",
				errorCount: "4",
				p95DurationMs: 35,
				firstSeen: "2026-09-02 10:00:00",
				lastSeen: "2026-09-20 14:00:00",
			},
			{
				serviceName: "api",
				spanName: "POST /v1/orders",
				spanCount: "120",
				errorCount: "0",
				p95DurationMs: 50,
				firstSeen: "2026-09-02 10:00:00",
				lastSeen: "2026-09-30 14:00:00",
			},
		],
	},
	{
		// A different missing table: a real failure, not a reason to retry on raw spans.
		// Only the rollup SQL fails: a wrongful retry would then succeed on raw spans.
		match: (sql) => Str.includes("FROM service_operations_")(sql) && Str.includes("'byo-broken'")(sql),
		failure: {
			message: "Unknown table expression identifier 'some_other_table'",
			type: "UNKNOWN_TABLE",
		},
	},
	{
		// A cluster without the operation rollups that the capability probe could not see.
		match: (sql) => Str.includes("FROM service_operations_")(sql) && Str.includes("'byo-api'")(sql),
		failure: {
			message: "Unknown table expression identifier 'service_operations_minutely'",
			type: "UNKNOWN_TABLE",
		},
	},
	{
		match: (sql) =>
			Str.includes("GROUP BY name")(sql) && Str.includes(" AS name,")(sql)
				? (sqlSeen.push(sql), true)
				: false,
		rows: [{ name: "GET /v1/users/{id}", value: 42 }],
	},
	{
		match: (sql) => (Str.includes("metric_catalog")(sql) ? (sqlSeen.push(sql), true) : false),
		rows: [
			{ signal: "traces", count: "12", lastSeen: "2026-10-01 11:59:00" },
			{ signal: "metrics", count: "0", lastSeen: "1970-01-01 00:00:00" },
		],
	},
	{
		match: (sql) => /FROM logs\b/.test(sql),
		rows: [{ signal: "logs", count: "0", lastSeen: "1970-01-01 00:00:00" }],
	},
	{
		match: (sql) => Str.includes("service_usage")(sql),
		rows: [
			{
				signal: "traces",
				count: "5000",
				firstSeen: "2026-09-25 00:00:00",
				lastSeen: "2026-10-01 12:00:00",
			},
			{
				signal: "logs",
				count: "300",
				firstSeen: "2026-09-25 00:00:00",
				lastSeen: "2026-10-01 08:00:00",
			},
			{
				signal: "metrics",
				count: "0",
				firstSeen: "1970-01-01 00:00:00",
				lastSeen: "1970-01-01 00:00:00",
			},
			{
				signal: "sessions",
				count: "0",
				firstSeen: "1970-01-01 00:00:00",
				lastSeen: "1970-01-01 00:00:00",
			},
		],
	},
]

let rt: EvalRuntime

beforeAll(() => {
	installFakeWarehouse(fixtures)
	rt = makeEvalRuntime(OrganizationFeatureFlagsService.allEnabled)
})

afterAll(async () => {
	restoreWarehouse()
	await rt.dispose()
})

const call = (name: string, params: Record<string, unknown>) =>
	runToolDirect(rt, name, params) as Promise<McpToolResult>

describe("service_deployments", () => {
	it("keeps versions and reports an unavailable deployment history without leaking storage messages", async () => {
		const service = await rt.runtime.runPromise(Effect.service(DeploymentsService))
		const read = vi
			.spyOn(service, "list")
			.mockReturnValue(Effect.fail(new DeploymentStorageError({ message: "private database detail" })))
		try {
			const result = await call("service_deployments", { service: "api", end_time: END })
			const output = Schema.decodeUnknownSync(ServiceDeploymentsOutput)(result.structuredContent)
			expect(output.recordedUnavailable).toBe(true)
			expect(output.versions.length).toBeGreaterThan(0)
			expect(markdown(result)).toContain("Recorded deployments are temporarily unavailable")
			expect(JSON.stringify(result)).not.toContain("private database detail")
		} finally {
			read.mockRestore()
		}
	})

	it("keeps the other attempts when a deployment disappears between list and get", async () => {
		const service = await rt.runtime.runPromise(Effect.service(DeploymentsService))
		const ids = await rt.runtime.runPromise(
			Effect.gen(function* () {
				yield* TestClock.setTime(Date.UTC(2026, 9, 1, 10))
				return yield* Effect.forEach(["first", "pruned", "last"], (release) =>
					Effect.gen(function* () {
						yield* TestClock.adjust("1 second")
						const { row } = yield* service.record(rt.tenant.orgId, {
							stack: "retention",
							stage: "prd",
							services: ["retention-api"],
							release,
						})
						return row.id
					}),
				)
			}).pipe(Effect.provide(TestClock.layer())),
		)
		const params = { service: "retention-api", end_time: END }
		const get = service.get
		const read = vi
			.spyOn(service, "get")
			.mockImplementation((orgId, id) =>
				id === ids[1]
					? Effect.fail(
							new DeploymentNotFoundError({ deploymentId: id, message: "private detail" }),
						)
					: get(orgId, id),
			)
		try {
			const result = await call("service_deployments", params)
			const output = Schema.decodeUnknownSync(ServiceDeploymentsOutput)(result.structuredContent)
			expect(Arr.map(output.recorded ?? [], (r) => r.release)).toEqual(["last", "first"])
			expect(output.recordedReadFailures).toBe(1)
			expect(output.recordedUnavailable).toBeUndefined()
			expect(markdown(result)).toContain("Could not load details for 1 of 3 recorded deployments")
			expect(markdown(result)).toContain("retention/prd")
			expect(JSON.stringify(result)).not.toContain("private detail")

			read.mockReturnValue(Effect.fail(new DeploymentStorageError({ message: "private detail" })))
			const unavailable = await call("service_deployments", params)
			expect(markdown(unavailable)).toContain("Could not load details for 3 of 3 recorded deployments")
			expect(JSON.stringify(unavailable)).not.toContain("private detail")

			read.mockImplementation((orgId, id) =>
				id === ids[1]
					? Effect.fail(new DeploymentsDisabledError({ message: "disabled" }))
					: get(orgId, id),
			)
			const disabled = await call("service_deployments", params)
			expect(
				Schema.decodeUnknownSync(ServiceDeploymentsOutput)(disabled.structuredContent).recorded,
			).toBeUndefined()
			expect(markdown(disabled)).not.toContain("retention/prd")
		} finally {
			read.mockRestore()
		}
	})

	it("filters by service before limiting recorded runs in a busy environment", async () => {
		await rt.runtime.runPromise(
			Effect.gen(function* () {
				const deployments = yield* DeploymentsService
				yield* TestClock.setTime(Date.UTC(2026, 9, 1, 10))
				yield* Effect.forEach(
					Arr.range(1, 106),
					(i) =>
						deployments
							.record(rt.tenant.orgId, {
								stack: "busy",
								stage: "prd",
								environment: "production",
								services: [i <= 6 ? "checkout" : "checkout-worker"],
								release: i === 6 ? "release-2026-10-01-green" : "run-" + i,
							})
							.pipe(Effect.andThen(TestClock.adjust("1 second"))),
					{ discard: true },
				)
			}).pipe(Effect.provide(TestClock.layer())),
		)
		const result = await call("service_deployments", {
			service: "checkout",
			environment: "production",
			end_time: END,
		})
		const output = Schema.decodeUnknownSync(ServiceDeploymentsOutput)(result.structuredContent)
		expect(Arr.map(output.recorded ?? [], (r) => r.release)).toEqual([
			"release-2026-10-01-green",
			"run-5",
			"run-4",
			"run-3",
			"run-2",
		])
		expect(markdown(result)).toContain("release-2026-10-01-green")
		expect(output.recordedTruncated).toBe(true)
		expect(markdown(result)).toContain("showing the latest 5 matches")
	})

	it("enriches failed attempts only for callers with deployment access", async () => {
		await rt.runtime.runPromise(
			TestClock.setTime(Date.UTC(2026, 9, 1, 12)).pipe(
				Effect.andThen(
					Effect.flatMap(DeploymentsService, (d) =>
						d.record(rt.tenant.orgId, {
							stack: "private-shop",
							stage: "prd",
							environment: "production",
							release: "stack-sha",
							outcome: "failed",
							finished_at: "2026-10-01T10:00:00.000Z",
							snapshot: {
								v: 1,
								source: "alchemy",
								parser: 1,
								region: "eu",
								resources: [
									{
										fqn: "worker",
										type: "Cloudflare.Worker",
										status: "updating",
										ids: {},
										service: "api",
										release: "worker-sha",
									},
								],
								edges: [],
							},
						}),
					),
				),
				Effect.provide(TestClock.layer()),
			),
		)
		const params = { service: "api", environment: "production", end_time: END }
		const result = await call("service_deployments", params)
		expect(
			Schema.decodeUnknownSync(ServiceDeploymentsOutput)(result.structuredContent).recorded,
		).toMatchObject([
			{
				stack: "private-shop",
				outcome: "failed",
				region: "eu",
				unsettled: ["worker updating"],
				overrides: ["api worker-sha"],
			},
		])
		expect(markdown(result)).toContain("Environment")
		expect(markdown(result)).toContain("eu")
		for (const tenant of [
			{ ...rt.tenant, permissions: ["telemetry:read"] as const },
			{ ...rt.tenant, scopes: ["telemetry:read"] },
		]) {
			const limited = await runToolDirect({ ...rt, tenant }, "service_deployments", params)
			expect(limited.isError).toBeUndefined()
			expect(JSON.stringify(limited)).not.toContain("private-shop")
		}
	})

	it("lists versions newest first, marks the live one and compares it with the previous", async () => {
		const result = await call("service_deployments", { service: "api", end_time: END })
		expect(result.isError).toBeUndefined()
		const output = Schema.decodeUnknownSync(ServiceDeploymentsOutput)(result.structuredContent)
		expect(output.lastSeenPrecision).toBe("minute")
		expect(Arr.map(output.versions, (v) => [Str.slice(0, 1)(v.commitSha), v.live])).toEqual([
			["b", true],
			["a", false],
		])
		expect(output.versions[0]?.errorRate).toBeCloseTo(0.05)
		const text = markdown(result)
		expect(text).toContain("Newest vs previous version")
		expect(text).toContain("+4.00 pp")
		expect(text).toContain('`compare_periods around_time="2026-10-01T09:00:00.000Z"')
		expect(sqlSeen.at(-1)).toContain("service_overview_minutely")
		expect(sqlSeen.at(-1)).not.toContain("service_overview_hourly.Hour AS bBucket")
	})

	it("reports service.version when the service provides no revision", async () => {
		const result = await call("service_deployments", {
			service: "payment",
			environment: "production",
			end_time: END,
		})
		const output = Schema.decodeUnknownSync(ServiceDeploymentsOutput)(result.structuredContent)
		expect(output.versions[0]).toMatchObject({ serviceVersion: "3.2.0", commitSha: "", live: true })
		expect(markdown(result)).toContain("3.2.0 | 3.1.0")
		expect(markdown(result)).toContain("3.2.0 rollout")
		const sql = sqlSeen.at(-1)
		expect(sql).toContain("ResourceAttributes['service.version'] NOT IN")
		expect(sql).toContain("ResourceAttributes['vcs.ref.head.revision'] IN ('', 'unknown', 'N/A')")
		expect(sql).toContain("traces.ServiceName = 'payment'")
		expect(sql).toContain("traces.ResourceAttributes['deployment.environment.name']")
	})

	it("adds the hourly tier past seven days", async () => {
		const result = await call("service_deployments", { start_time: "2026-09-10 12:00:00", end_time: END })
		const output = Schema.decodeUnknownSync(ServiceDeploymentsOutput)(result.structuredContent)
		expect(output.lastSeenPrecision).toBe("hour")
		expect(sqlSeen.at(-1)).toContain("service_overview_hourly.Hour AS bBucket")
	})

	it("reads the hourly tier for a short window older than the minutely retention", async () => {
		const result = await call("service_deployments", {
			start_time: "2026-05-01 00:00:00",
			end_time: "2026-05-03 00:00:00",
		})
		const output = Schema.decodeUnknownSync(ServiceDeploymentsOutput)(result.structuredContent)
		expect(output.lastSeenPrecision).toBe("hour")
		expect(sqlSeen.at(-1)).toContain("service_overview_hourly.Hour AS bBucket")
	})

	it("caps versions per service and environment instead of only globally", async () => {
		await call("service_deployments", { end_time: END })
		expect(sqlSeen.at(-1)).toContain("PARTITION BY serviceName, environment")
		expect(sqlSeen.at(-1)).toContain("versionRank <= 20")
	})
})

describe("route_usage", () => {
	it("splits method and route and reads the operations rollups", async () => {
		const result = await call("route_usage", { search: "/v1/", sort: "least_recent", end_time: END })
		expect(result.isError).toBeUndefined()
		const output = Schema.decodeUnknownSync(RouteUsageOutput)(result.structuredContent)
		expect(output.routes[0]).toMatchObject({ method: "GET", route: "/v1/users/{id}", spanCount: 200 })
		expect(output.routes[0]?.errorRate).toBeCloseTo(0.02)
		expect(sqlSeen.at(-1)).toContain("service_operations_hourly")
		expect(sqlSeen.at(-1)).toContain("ORDER BY lastSeen ASC")
		expect(markdown(result)).toContain("`search_traces")
	})

	it("rejects an unknown sort and narrows a window past 90 days", async () => {
		const sort = await call("route_usage", { sort: "oldest" })
		expect(sort.isError).toBe(true)
		expect(markdown(sort)).toContain("`sort`")
		const wide = await call("route_usage", { start_time: "2026-06-01 00:00:00", end_time: END })
		expect(wide.isError).toBeUndefined()
		expect(markdown(wide)).not.toContain("2026-06-01 00:00:00")
	})
})

describe("route_usage paging", () => {
	it("says a page was cut and hands over the call for the next one, in the same window", async () => {
		const result = await call("route_usage", { limit: 1, offset: 3, end_time: END })
		const output = Schema.decodeUnknownSync(RouteUsageOutput)(result.structuredContent)
		expect(output.routes).toHaveLength(1)
		expect(output.truncated).toBe(true)
		// One extra row says whether another page exists.
		expect(sqlSeen.at(-1)).toMatch(/LIMIT 2\s+OFFSET 3/)
		const text = markdown(result)
		expect(text).toContain("Showing 1 routes from #4.")
		expect(text).toContain(`end_time="${END}"`)
		expect(text).toContain("offset=4 limit=1")
	})

	it("offers no next page past the offset cap, where it would read the same page again", async () => {
		const result = await call("route_usage", { limit: 1, offset: 5000, end_time: END })
		expect(Schema.decodeUnknownSync(RouteUsageOutput)(result.structuredContent).truncated).toBe(true)
		expect(markdown(result)).not.toContain("Next page")
	})

	it("reads a full last page as complete", async () => {
		const output = Schema.decodeUnknownSync(RouteUsageOutput)(
			(await call("route_usage", { limit: 2, end_time: END })).structuredContent,
		)
		expect(output.truncated).toBe(false)
		expect(output.routes).toHaveLength(2)
	})
})

describe("get_service_top_operations", () => {
	it("filters by environment and reads the latency spellings agents send", async () => {
		const result = await call("get_service_top_operations", {
			service: "api",
			environment: "production",
			metric: "p95",
			end_time: END,
		})
		expect(result.isError).toBeUndefined()
		const output = Schema.decodeUnknownSync(GetServiceTopOperationsOutput)(result.structuredContent)
		expect(output.metric).toBe("p95_duration")
		expect(output.environment).toBe("production")
		expect(sqlSeen.at(-1)).toContain("'production'")
		// The second of the merged (0.5, 0.95, 0.99) levels, off the operation rollups.
		expect(sqlSeen.at(-1)).toContain("FROM service_operations_hourly")
		expect(sqlSeen.at(-1)).toContain("(bDurationQuantiles), 2)")
	})

	it("falls back to raw spans on a cluster without the operation rollups", async () => {
		const result = await call("get_service_top_operations", {
			service: "byo-api",
			metric: "count",
			end_time: END,
		})
		expect(result.isError).toBeUndefined()
		expect(sqlSeen.at(-1)).toContain("FROM traces")
		expect(sqlSeen.at(-1)).not.toContain("service_operations_")
	})

	it("does not retry on raw spans for another missing table", async () => {
		const before = sqlSeen.length
		const result = await call("get_service_top_operations", {
			service: "byo-broken",
			metric: "count",
			end_time: END,
		})
		expect(result.isError).toBe(true)
		expect(sqlSeen.length).toBe(before)
	})

	it("ranks apdex off raw spans, which the rollups cannot score", async () => {
		const result = await call("get_service_top_operations", {
			service: "api",
			metric: "apdex",
			end_time: END,
		})
		expect(result.isError).toBeUndefined()
		expect(sqlSeen.at(-1)).toContain("FROM traces")
		expect(sqlSeen.at(-1)).not.toContain("service_operations_")
	})

	it("reads every environment when none is given", async () => {
		await call("get_service_top_operations", { service: "api", metric: "P99", end_time: END })
		expect(sqlSeen.at(-1)).not.toContain("'production'")
		expect(sqlSeen.at(-1)).toContain("(bDurationQuantiles), 3)")
	})
})

describe("ingest_freshness", () => {
	it("tells a receiving signal from a stalled one and one never sent", async () => {
		const result = await call("ingest_freshness", { end_time: END })
		expect(result.isError).toBeUndefined()
		const output = Schema.decodeUnknownSync(IngestFreshnessOutput)(result.structuredContent)
		expect(output.probeWindow).toEqual({ start: "2026-10-01 11:00:00", end: END })
		expect(Arr.map(output.signals, (s) => [s.signal, s.status])).toEqual([
			["traces", "receiving"],
			["logs", "stalled"],
			["metrics", "none"],
		])
		expect(output.signals[0]?.lagSeconds).toBe(60)
		const probeSql = sqlSeen.at(-1) ?? ""
		expect(probeSql).toContain("FROM service_operations_minutely")
		expect(probeSql).toContain("metric_catalog.FirstSeen <= ")
		expect(probeSql).not.toMatch(/FROM logs\b/)
		expect(output.signals[1]?.lastHourWithData).toBe("2026-10-01 08:00:00")
		expect(markdown(result)).toContain("logs stopped while traces kept arriving")
	})

	it("calls a stale newest event delayed", () => {
		const row = freshnessRow(
			"traces",
			Date.parse("2026-10-01T12:00:00Z"),
			Option.some({ count: 3, lastSeen: "2026-10-01 11:40:00" }),
			Option.some({ count: 3, lastSeen: "2026-10-01 11:00:00" }),
		)
		expect(row).toMatchObject({ status: "delayed", lagSeconds: 1200 })
	})
})

describe("db_query_volume", () => {
	it("ranks shapes across databases without a db_system", async () => {
		const result = await call("db_query_volume", { start_time: "2026-09-30 12:00:00", end_time: END })
		expect(result.isError).toBeUndefined()
		const output = Schema.decodeUnknownSync(DbQueryVolumeOutput)(result.structuredContent)
		expect(output.queries[0]).toMatchObject({
			service: "api",
			dbSystem: "postgresql",
			calls: 900,
			p95Ms: 8,
		})
		expect(sqlSeen.at(-1)).not.toContain("DbSystem = ")
		expect(markdown(result)).toContain("| postgresql maple |")
	})

	it("passes db_system and service into both tiers", async () => {
		await call("db_query_volume", {
			db_system: "redis",
			service: "api",
			start_time: "2026-09-30 12:00:00",
			end_time: END,
		})
		const sql = sqlSeen.at(-1) ?? ""
		// Both tiers compare the folded system: a row sealed under an older spelling still matches.
		expect(sql).toContain(`${canonicalDbSystemSql("DbSystem")} = 'redis'`)
		expect(sql).toContain(`${DB_SYSTEM_ATTR_SQL} = 'redis'`)
		expect(sql).toContain("traces.ServiceName = 'api'")
	})

	it("folds an older db_system spelling to the current name before it reaches the SQL", async () => {
		await call("db_query_volume", {
			db_system: "Postgres",
			start_time: "2026-09-30 12:00:00",
			end_time: END,
		})
		const sql = sqlSeen.at(-1) ?? ""
		expect(sql).toContain(`${canonicalDbSystemSql("DbSystem")} = 'postgresql'`)
		expect(sql).not.toContain("'Postgres'")
	})
})

describe("ingest_usage", () => {
	it("folds the metric shapes together and totals every service", async () => {
		const result = await call("ingest_usage", { end_time: END })
		expect(result.isError).toBeUndefined()
		const output = Schema.decodeUnknownSync(IngestUsageOutput)(result.structuredContent)
		expect(output.services[0]).toMatchObject({
			service: "api",
			traceCount: 200,
			metricCount: 10,
			metricBytes: 100,
		})
		expect(output.totals).toMatchObject({ traceCount: 220, logCount: 11, totalBytes: 23200 })
		expect(markdown(result)).toContain("| (all) | 220 |")
	})
})
