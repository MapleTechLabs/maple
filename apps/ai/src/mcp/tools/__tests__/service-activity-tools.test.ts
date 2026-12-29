import { afterAll, beforeAll, describe, expect, it } from "@effect/vitest"
import { TestClock } from "effect/testing"
import { vi } from "vitest"
import { DeploymentNotFoundError, DeploymentStorageError, DeploymentsDisabledError } from "@maple/domain/http"
import { DeploymentsService } from "@maple/backend-observability/deployments/DeploymentsService"
import { OrganizationFeatureFlagsService } from "@maple/backend-core/org/OrganizationFeatureFlagsService"
import { Effect, Option, Schema, Array as Arr, String as Str } from "effect"
import {
	DbQueryVolumeOutput,
	IngestFreshnessOutput,
	IngestUsageOutput,
	ServiceDeploymentsOutput,
} from "@maple/mcp-outputs"

import { freshnessRow } from "@maple/query-engine/observability"
import type { McpToolResult } from "../types"
import { installFakeWarehouse, restoreWarehouse, type FixtureRule } from "../../__evals__/fake-warehouse"
import { makeEvalRuntime, markdown, runToolDirect, type EvalRuntime } from "../../__evals__/eval-runtime"

const END = "2026-10-01 12:00:00"
const sqlSeen: string[] = []

// Each tool reads one distinctive table; the probe and history unions of ingest_freshness differ by table.
const fixtures: FixtureRule[] = [
	{
		match: (sql) => (Str.includes("bucketCallCount")(sql) ? (sqlSeen.push(sql), true) : false),
		rows: [
			{
				sourceService: "cron",
				targetService: "billing",
				callCount: "12",
				errorCount: "6",
				avgDurationMs: 40,
				maxDurationMs: 90,
				estimatedSpanCount: "12",
			},
		],
	},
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
				estimatedQueryCount: 9000,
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
		rows: (sql) =>
			Arr.take(
				[
					{ name: "GET /v1/users/{id}", value: 42 },
					...(Str.includes("'busy-api'")(sql) ? [{ name: "POST /v1/orders", value: 7 }] : []),
				],
				Number(/LIMIT (\d+)/.exec(sql)?.[1] ?? 0),
			),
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
			expect(markdown(result)).toMatch(/compare_periods [^`]*environment="production"/)
			expect(markdown(result)).toMatch(/find_errors [^`]*environment="production"/)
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
})

describe("route_usage", () => {
	it("rejects an unknown sort and narrows a window past 90 days", async () => {
		const sort = await call("route_usage", { sort: "oldest" })
		expect(sort.isError).toBe(true)
		expect(markdown(sort)).toContain("`sort`")
		const wide = await call("route_usage", { start_time: "2026-06-01 00:00:00", end_time: END })
		expect(wide.isError).toBeUndefined()
		expect(markdown(wide)).not.toContain("2026-06-01 00:00:00")
	})

	it("points at traces from around the route's last call, in the same environment", async () => {
		const result = await call("route_usage", {
			sort: "least_recent",
			environment: "production",
			start_time: "2026-09-01 00:00:00",
			end_time: END,
		})
		expect(markdown(result)).toContain(
			'environment="production" start_time="2026-09-20 13:00:00" end_time="2026-09-20 15:00:00"`: traces for GET',
		)
		expect(markdown(result)).toContain('span_name="GET /v1/users/{id}"')
		expect(markdown(result)).not.toContain("http_method=")
	})
})

describe("get_service_top_operations", () => {
	it("says when the limit cut the list, and only then", async () => {
		const top = (limit: number) =>
			call("get_service_top_operations", {
				service: "busy-api",
				metric: "count",
				end_time: END,
				limit,
			})
		const cut = await top(1)
		expect(markdown(cut)).toContain("Only the top 1 by count are listed.")
		expect(markdown(cut)).not.toContain("POST /v1/orders")
		const full = await top(2)
		expect(markdown(full)).toContain("POST /v1/orders")
		expect(markdown(full)).not.toContain("Only the top")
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
		expect(markdown(result)).toContain(
			`span_name="GET /v1/users/{id}" start_time="2026-10-01 06:00:00" end_time="${END}"`,
		)
	})
})

it("ingest_freshness", async () => {
	// tells a receiving signal from a stalled one and one never sent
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

	// calls a stale newest event delayed
	const row = freshnessRow(
		"traces",
		Date.parse("2026-10-01T12:00:00Z"),
		Option.some({ count: 3, lastSeen: "2026-10-01 11:40:00" }),
		Option.some({ count: 3, lastSeen: "2026-10-01 11:00:00" }),
	)
	expect.soft(row).toMatchObject({ status: "delayed", lagSeconds: 1200 })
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
		// Ranked by the sampling-corrected count, so the table shows it beside the stored one.
		expect(markdown(result)).toContain("| 900 (~9,000 est.) |")
		expect(markdown(result)).toContain(
			`diagnose_service service="api" start_time="2026-09-30 12:00:00" end_time="${END}"`,
		)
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
		expect(markdown(result)).toContain("23.2 KB")
	})

	it("names the whole hours it counted", async () => {
		const result = await call("ingest_usage", {
			start_time: "2026-10-01 11:20:00",
			end_time: "2026-10-01 11:50:00",
		})
		expect(markdown(result)).toContain("Hours counted: 2026-10-01 11:00:00 to 2026-10-01 12:00:00")
	})
})

describe("service_map", () => {
	it("reads one service's own edges and carries the window into the next calls", async () => {
		sqlSeen.length = 0
		const result = await call("service_map", {
			service: "cron",
			environment: "production",
			start_time: "2026-10-01 06:00:00",
			end_time: END,
		})
		const [sql = ""] = sqlSeen
		expect(sql).toContain("SourceService = 'cron'")
		expect(sql).toContain("TargetService = 'cron'")
		const text = markdown(result)
		expect(text).toContain("cron → billing")
		expect(text).toContain(
			`diagnose_service service="billing" environment="production" start_time="2026-10-01 06:00:00" end_time="${END}"`,
		)
	})
})
