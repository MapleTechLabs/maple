// TEST-SEAM: This focused test replaces process-global modules that have no instance-level injection seam.
// BOUNDARY-FILE: Test doubles preserve opaque values so the consuming boundary can be exercised.
import { describe, it } from "@effect/vitest"
import { Effect, Schema, Array as Arr, String as Str } from "effect"
import { strict as assert } from "node:assert"
import { beforeEach, vi } from "vitest"
import { mockedWarehouse } from "./testing"

const executeQueryEngineMock = vi.fn()
const listMetricsMock = vi.fn()
const runWarehouseQueryMock = vi.fn()

vi.mock("./effect-utils", () => ({
	WarehouseDateTimeString: Schema.String,
	decodeInput: (_schema: unknown, data: unknown) => Effect.succeed(data),
	invalidWarehouseInput: () => Effect.fail("invalid"),
	extractFacets: () => [],
	executeQueryEngine: (...args: unknown[]) => executeQueryEngineMock(...args),
	runWarehouseQuery: (_operation: string, execute: () => unknown) =>
		runWarehouseQueryMock(_operation, execute),
}))

vi.mock("./metrics", () => ({
	listMetrics: (...args: unknown[]) => listMetricsMock(...args),
}))

import { getServiceOverview } from "./services"

// One hour window → durationSeconds = 3600.
const START = "2026-02-01 00:00:00"
const END = "2026-02-01 01:00:00"

// Raw service-overview row: 100 traced/entry spans, no per-span sampling weight
// (estimatedSpanCount == spanCount), so sum(SampleRate) alone yields no estimate.
const overviewRow = {
	serviceName: "frontend",
	serviceNamespace: "web",
	environment: "production",
	throughput: 100,
	errorCount: 0,
	estimatedErrorCount: 0,
	spanCount: 100,
	p50LatencyMs: 1,
	p95LatencyMs: 2,
	p99LatencyMs: 3,
	estimatedSpanCount: 100,
	firstSeen: "2026-02-01 00:00:00",
	// ClickHouse serializes `tuple(...)` as a positional array:
	// [sha, spanCount, errorCount, firstSeen].
	commits: [["abc1234", 100, 0, "2026-02-01 00:00:00"]],
}

describe("getServiceOverview throughput resolution", () => {
	beforeEach(() => {
		executeQueryEngineMock.mockReset()
		listMetricsMock.mockReset()
		runWarehouseQueryMock.mockReset()
		runWarehouseQueryMock.mockReturnValue(Effect.succeed({ data: [overviewRow] }))
	})

	it.effect(
		"extrapolates list throughput from the env-scoped sum(SampleRate) estimate, ignoring the SpanMetrics `calls` counter",
		() =>
			Effect.gen(function* () {
				// The SpanMetrics `calls` counter is deliberately NOT consulted on the
				// overview (it's all-environment and would over-report per-env rows), so
				// even if the catalog advertises it and a query would return a value,
				// throughput must come from the env-scoped estimate below.
				listMetricsMock.mockReturnValue(
					Effect.succeed({ data: [{ metricName: "span.metrics.calls", metricType: "sum" }] }),
				)
				executeQueryEngineMock.mockImplementation(() =>
					Effect.succeed({
						result: {
							kind: "timeseries",
							data: [{ bucket: START, series: { frontend: 99999 } }],
						},
					}),
				)
				// 100 traced spans, but sum(SampleRate) estimates 1000 pre-sampling spans → 10x weight.
				runWarehouseQueryMock.mockReturnValue(
					Effect.succeed({ data: [{ ...overviewRow, estimatedSpanCount: 1000 }] }),
				)

				const { data } = yield* getServiceOverview({
					data: { startTime: START, endTime: END },
				})

				assert.strictEqual(data.length, 1)
				const svc = data[0]
				assert.ok(svc !== undefined)
				assert.strictEqual(svc.hasSampling, true)
				// throughput = estimated spans / durationSeconds = 1000 / 3600
				assert.ok(Math.abs(svc.throughput - 1000 / 3600) < 1e-9, `throughput=${svc.throughput}`)
				// traced = raw spans / durationSeconds = 100 / 3600
				assert.ok(
					Math.abs(svc.tracedThroughput - 100 / 3600) < 1e-9,
					`traced=${svc.tracedThroughput}`,
				)
				// weight = estimated / raw = 10x
				assert.ok(Math.abs(svc.samplingWeight - 10) < 1e-9, `weight=${svc.samplingWeight}`)

				// The SpanMetrics `calls` counter must not be queried for the overview.
				const spanMetricsCalls = Arr.filter(executeQueryEngineMock.mock.calls, (call) =>
					Str.includes("spanMetricsCalls")(String(call[0])),
				)
				assert.strictEqual(spanMetricsCalls.length, 0)
			}).pipe(mockedWarehouse),
	)

	it.effect("falls back to the traced count when no SpanMetrics `calls` data exists", () =>
		Effect.gen(function* () {
			// Distinct org → availability resolves to null (no calls metric in catalog).
			listMetricsMock.mockReturnValue(Effect.succeed({ data: [] }))
			executeQueryEngineMock.mockImplementation(() =>
				Effect.succeed({ result: { kind: "timeseries", data: [] } }),
			)

			const { data } = yield* getServiceOverview({
				data: { startTime: START, endTime: END },
			})

			assert.strictEqual(data.length, 1)
			const svc = data[0]
			assert.ok(svc !== undefined)
			assert.strictEqual(svc.hasSampling, false)
			assert.ok(Math.abs(svc.throughput - 100 / 3600) < 1e-9, `throughput=${svc.throughput}`)
			assert.ok(Math.abs(svc.samplingWeight - 1) < 1e-9, `weight=${svc.samplingWeight}`)

			// SpanMetrics timeseries must be skipped entirely when the catalog has no
			// calls metric (no wasted query).
			const spanMetricsCalls = Arr.filter(
				executeQueryEngineMock.mock.calls,
				(call) => call[0] === "queryEngine.spanMetricsCalls",
			)
			assert.strictEqual(spanMetricsCalls.length, 0)
		}).pipe(mockedWarehouse),
	)

	// Namespace variants are now collapsed by `serviceOverviewQuery` (argMax on
	// estimated span count) rather than in the browser, so the client receives one
	// already-merged row. What it still owns is the sampling-corrected error rate.
	it.effect("prefers the sampling-corrected error rate over the raw ratio", () =>
		Effect.gen(function* () {
			runWarehouseQueryMock.mockReturnValue(
				Effect.succeed({
					data: [
						{
							...overviewRow,
							serviceName: "dash-api",
							serviceNamespace: "api",
							throughput: 19_430,
							spanCount: 19_430,
							errorCount: 17,
							estimatedErrorCount: 169.9896246566982,
							estimatedSpanCount: 194_288.14159293,
						},
					],
				}),
			)

			const { data } = yield* getServiceOverview({
				data: { startTime: START, endTime: END },
			})

			assert.strictEqual(data.length, 1)
			assert.strictEqual(Arr.getUnsafe(data, 0).serviceName, "dash-api")
			assert.strictEqual(Arr.getUnsafe(data, 0).serviceNamespace, "api")
			// Weighted, not raw: 17/19_430 would read ~10x higher.
			assert.ok(
				Math.abs(Arr.getUnsafe(data, 0).errorRate - 169.9896246566982 / 194_288.14159293) < 1e-12,
				`errorRate=${Arr.getUnsafe(data, 0).errorRate}`,
			)
		}).pipe(mockedWarehouse),
	)
})
