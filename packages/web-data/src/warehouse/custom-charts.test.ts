// TEST-SEAM: This focused test replaces process-global modules that have no instance-level injection seam.
import { describe, it } from "@effect/vitest"
import { Effect, Schema, Array as Arr } from "effect"
import { strict as assert } from "node:assert"
import { beforeEach, expect, vi } from "vitest"
import { mockedWarehouse } from "./testing"
import { parseEpochMs } from "../lib/parse-epoch-ms"

const executeQueryEngineMock = vi.fn()

vi.mock("./effect-utils", async (importOriginal) => ({
	...(await importOriginal<typeof import("./effect-utils")>()),
	WarehouseDateTimeString: Schema.String,
	decodeInput: (_schema: unknown, data: unknown) => Effect.succeed(data),
	invalidWarehouseInput: () => Effect.fail("invalid"),
	executeQueryEngine: (...args: unknown[]) => executeQueryEngineMock(...args),
}))

import { WarehouseDecodeError } from "./effect-utils"

import {
	fillServiceDetailPoints,
	getCustomChartBreakdown,
	getCustomChartTimeSeries,
	getServiceDetailThroughputRefinement,
	mergeExactThroughput,
} from "./custom-charts"
import type { ServiceDetailTimeSeriesPoint } from "./services"

const spanMetricsCallsOf = () =>
	Arr.filter(executeQueryEngineMock.mock.calls, (call) => call[0] === "queryEngine.spanMetricsCalls")

describe("getServiceDetailThroughputRefinement", () => {
	beforeEach(() => {
		executeQueryEngineMock.mockReset()
		executeQueryEngineMock.mockImplementation(() =>
			Effect.succeed({ result: { kind: "timeseries", data: [] } }),
		)
	})

	it.effect(
		"queries the SpanMetrics `calls` counter as a per-bucket increase when sampling is active",
		() =>
			Effect.gen(function* () {
				yield* getServiceDetailThroughputRefinement({
					data: {
						serviceName: "sampled-svc",
						startTime: "2026-02-01 00:00:00",
						endTime: "2026-02-01 01:00:00",
						samplingActive: true,
					},
				})

				const calls = spanMetricsCallsOf()
				assert.strictEqual(calls.length, 1)
				const request = Arr.getUnsafe(Arr.getUnsafe(calls, 0), 1)
				assert.strictEqual(request.query.metric, "increase")
				// Every known spelling is matched in a single IN(...), with no listMetrics preflight.
				assert.deepStrictEqual(request.query.filters.metricNames, [
					"traces.span.metrics.calls",
					"span.metrics.calls",
					"calls",
				])
			}).pipe(mockedWarehouse),
	)

	it.effect("skips the slow query when the view is scoped to an environment", () =>
		Effect.gen(function* () {
			yield* getServiceDetailThroughputRefinement({
				data: {
					serviceName: "env-scoped-svc",
					startTime: "2026-02-01 00:00:00",
					endTime: "2026-02-01 01:00:00",
					environments: ["production"],
					samplingActive: true,
				},
			})

			assert.strictEqual(spanMetricsCallsOf().length, 0)
		}).pipe(mockedWarehouse),
	)
})

describe("getCustomChartTimeSeries", () => {
	beforeEach(() => {
		executeQueryEngineMock.mockReset()
		executeQueryEngineMock.mockImplementation(() =>
			Effect.succeed({ result: { kind: "timeseries", data: [] } }),
		)
	})

	it.effect("sends the logs body search and severity floor to the engine", () =>
		Effect.gen(function* () {
			yield* getCustomChartTimeSeries({
				data: {
					source: "logs",
					metric: "count",
					groupBy: "severity",
					startTime: "2026-02-01 00:00:00",
					endTime: "2026-02-01 01:00:00",
					filters: { search: "timeout", minSeverity: 13 },
				},
			})

			const request = Arr.getUnsafe(Arr.getUnsafe(executeQueryEngineMock.mock.calls, 0), 1)
			assert.strictEqual(request.query.filters.search, "timeout")
			assert.strictEqual(request.query.filters.minSeverity, 13)
		}).pipe(mockedWarehouse),
	)

	it.effect("raises WarehouseDecodeError on unexpected result kind", () =>
		Effect.gen(function* () {
			executeQueryEngineMock.mockImplementation(() =>
				Effect.succeed({ result: { kind: "breakdown", data: [] } }),
			)
			const error = yield* Effect.flip(
				getCustomChartTimeSeries({
					data: {
						source: "logs",
						metric: "count",
						groupBy: "severity",
						startTime: "2026-02-01 00:00:00",
						endTime: "2026-02-01 01:00:00",
					},
				}),
			)
			expect(error).toBeInstanceOf(WarehouseDecodeError)
		}).pipe(mockedWarehouse),
	)
})

describe("getCustomChartBreakdown", () => {
	beforeEach(() => {
		executeQueryEngineMock.mockReset()
		executeQueryEngineMock.mockImplementation(() =>
			Effect.succeed({ result: { kind: "breakdown", source: "logs", data: [] } }),
		)
	})

	it.effect("sends a logs breakdown's event names to the engine", () =>
		Effect.gen(function* () {
			yield* getCustomChartBreakdown({
				data: {
					source: "logs",
					metric: "count",
					groupBy: "service",
					startTime: "2026-02-01 00:00:00",
					endTime: "2026-02-01 01:00:00",
					filters: { eventNames: ["cart.add"] },
				},
			})

			const request = Arr.getUnsafe(Arr.getUnsafe(executeQueryEngineMock.mock.calls, 0), 1)
			assert.deepStrictEqual(request.query.filters.eventNames, ["cart.add"])
		}).pipe(mockedWarehouse),
	)

	it.effect("raises WarehouseDecodeError on unexpected result kind", () =>
		Effect.gen(function* () {
			executeQueryEngineMock.mockImplementation(() =>
				Effect.succeed({ result: { kind: "timeseries", data: [] } }),
			)
			const error = yield* Effect.flip(
				getCustomChartBreakdown({
					data: {
						source: "logs",
						metric: "count",
						groupBy: "service",
						startTime: "2026-02-01 00:00:00",
						endTime: "2026-02-01 01:00:00",
					},
				}),
			)
			expect(error).toBeInstanceOf(WarehouseDecodeError)
		}).pipe(mockedWarehouse),
	)
})

describe("mergeExactThroughput", () => {
	const point = (bucket: string, throughput: number, traced: number): ServiceDetailTimeSeriesPoint => ({
		bucket,
		throughput,
		tracedThroughput: traced,
		hasSampling: false,
		samplingWeight: 1,
		errorRate: 0,
		p50LatencyMs: 0,
		p95LatencyMs: 0,
		p99LatencyMs: 0,
		apdexScore: 0,
		totalCount: traced,
		partial: false,
	})

	it("overrides the estimate with the exact value and recomputes sampling weight/flag", () => {
		const points = [point("2026-02-01T00:00:00.000Z", 100, 100)]
		const merged = mergeExactThroughput(points, new Map([["2026-02-01T00:00:00.000Z", 1000]]))
		expect(Arr.getUnsafe(merged, 0).throughput).toBe(1000)
		expect(Arr.getUnsafe(merged, 0).samplingWeight).toBe(10)
		expect(Arr.getUnsafe(merged, 0).hasSampling).toBe(true)
		// Traced count is left untouched.
		expect(Arr.getUnsafe(merged, 0).tracedThroughput).toBe(100)
	})
})

describe("fillServiceDetailPoints", () => {
	it("flags nothing partial for a historical window ending well before now", () => {
		const start = "2026-02-01 00:00:00"
		const end = "2026-02-01 01:00:00"
		const nowMs = parseEpochMs("2026-02-02T00:00:00Z") // a full day after the window

		const result = fillServiceDetailPoints([], start, end, 120, nowMs)

		expect(result.length).toBeGreaterThan(1)
		expect(Arr.every(result, (p) => p.partial === false)).toBe(true)
	})
})
