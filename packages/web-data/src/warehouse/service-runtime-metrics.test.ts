// TEST-SEAM: `executeQueryEngine` and `runWarehouseQuery` are this module's network boundary; the
// tests answer them in memory.
import { Array as Arr, Effect } from "effect"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { mockedWarehouse } from "./testing"

const executeQueryEngineMock = vi.fn()
const runWarehouseQueryMock = vi.fn()
const listMetricsMock = vi.fn()

vi.mock("./effect-utils", async (importOriginal) => ({
	...(await importOriginal<typeof import("./effect-utils")>()),
	executeQueryEngine: (...args: ReadonlyArray<unknown>) => executeQueryEngineMock(...args),
	runWarehouseQuery: (...args: ReadonlyArray<unknown>) => runWarehouseQueryMock(...args),
}))
vi.mock("./metrics", () => ({ listMetrics: (...args: ReadonlyArray<unknown>) => listMetricsMock(...args) }))

import { getServiceRuntimePanel } from "./service-runtime-metrics"

const WINDOW = { startTime: "2026-10-01 11:00:00", endTime: "2026-10-01 12:00:00" }

const spans = (runtimeName: string, runtimeVersion: string, sdkLanguage: string, executableName = "") => ({
	runtimeName,
	runtimeVersion,
	executableName,
	sdkLanguage,
	spans: 100,
})
const metric = (metricName: string, metricType: string) => ({ metricName, metricType })

interface World {
	readonly runtimes: ReadonlyArray<ReturnType<typeof spans>>
	readonly metrics: ReadonlyArray<ReturnType<typeof metric>>
	/** Each metric's one value per bucket; a name absent here answers with no rows. */
	readonly values?: Readonly<Record<string, number>>
}

const given = (world: World) => {
	runWarehouseQueryMock.mockImplementation(() => Effect.succeed({ data: world.runtimes }))
	listMetricsMock.mockImplementation(() => Effect.succeed({ data: world.metrics }))
	executeQueryEngineMock.mockImplementation(
		(_operation: string, request: { query: { filters: { metricName: string } } }) => {
			const value = world.values?.[request.query.filters.metricName]
			return Effect.succeed({
				result: {
					kind: "timeseries",
					data:
						value === undefined
							? []
							: [
									{ bucket: "2026-10-01T11:00:00.000Z", series: { all: value } },
									{ bucket: "2026-10-01T11:05:00.000Z", series: { all: value } },
								],
				},
			})
		},
	)
}

const panel = (serviceName = "checkout-api") =>
	Effect.runPromise(mockedWarehouse(getServiceRuntimePanel({ data: { serviceName, ...WINDOW } })))

/** The metric each warehouse read asked for, with its aggregation. */
const asked = () =>
	Arr.map(executeQueryEngineMock.mock.calls, (call) => {
		const request: { query: { metric: string; filters: { metricName: string; metricType: string } } } =
			call[1]
		return [request.query.filters.metricName, request.query.filters.metricType, request.query.metric]
	})

beforeEach(() => {
	executeQueryEngineMock.mockReset()
	runWarehouseQueryMock.mockReset()
	listMetricsMock.mockReset()
})

describe("getServiceRuntimePanel", () => {
	it("reads the runtime's series from the names the service reports, scoped to the service", async () => {
		given({
			runtimes: [spans("nodejs", "v22.11.0", "nodejs")],
			metrics: [
				metric("v8js.memory.heap.used", "gauge"),
				metric("nodejs.eventloop.delay.max", "gauge"),
				metric("v8js.gc.duration", "histogram"),
				metric("nodejs.eventloop.utilization", "gauge"),
				metric("http.server.request.duration", "histogram"),
			],
			values: {
				"v8js.memory.heap.used": 64_000_000,
				"nodejs.eventloop.delay.max": 0.012,
				"v8js.gc.duration": 0.004,
			},
		})
		const result = await panel()
		expect(result).toMatchObject({ runtime: "nodejs", version: "22.11.0" })
		expect(Arr.map(result?.series ?? [], (s) => [s.id, s.metricName, s.unit, s.points.length])).toEqual([
			["heap", "v8js.memory.heap.used", "bytes", 2],
			["event-loop-delay", "nodejs.eventloop.delay.max", "seconds", 2],
			["gc-pause", "v8js.gc.duration", "seconds", 2],
		])
		expect(asked()).toEqual([
			["v8js.memory.heap.used", "gauge", "avg"],
			["nodejs.eventloop.delay.max", "gauge", "max"],
			["v8js.gc.duration", "histogram", "max"],
		])
		expect(listMetricsMock.mock.calls[0]?.[0]).toEqual({
			data: { ...WINDOW, service: "checkout-api", limit: 1000 },
		})
		const first: { query: { filters: { serviceName: string } } } =
			executeQueryEngineMock.mock.calls[0]?.[1]
		expect(first.query.filters.serviceName).toBe("checkout-api")
	})

	it("scopes every series to the service, for a name the where clause cannot quote too", async () => {
		// Both quote kinds: no quoted spelling exists, so a where clause would have dropped the filter.
		const name = `it's "x"`
		given({
			runtimes: [],
			metrics: [
				{ metricName: "jvm.memory.used", metricType: "sum" },
				{ metricName: "jvm.thread.count", metricType: "sum" },
			],
		})
		await panel(name)
		const sent: ReadonlyArray<{
			query: { filters: { serviceName?: string; attributeFilters?: ReadonlyArray<unknown> } }
		}> = Arr.map(executeQueryEngineMock.mock.calls, (call) => call[1])
		expect(sent.length).toBeGreaterThan(0)
		expect(Arr.map(sent, (request) => request.query.filters.serviceName)).toEqual(
			Arr.map(sent, () => name),
		)
		// The heap series keeps its own attribute condition beside the service.
		expect(JSON.stringify(sent[0]?.query.filters)).toContain("heap")
	})

	it("scales an older name into the series' unit", async () => {
		given({
			runtimes: [],
			metrics: [metric("process.runtime.nodejs.event_loop.lag.max", "gauge")],
			values: { "process.runtime.nodejs.event_loop.lag.max": 25_000_000 },
		})
		const result = await panel()
		expect(result?.runtime).toBe("nodejs")
		expect(Arr.map(result?.series[0]?.points ?? [], (point) => point.value)).toEqual([0.025, 0.025])
	})

	it("answers a known runtime with no series when the service sends no runtime metrics", async () => {
		given({
			runtimes: [spans("go", "go1.25.4", "go")],
			metrics: [metric("http.server.request.duration", "histogram")],
		})
		expect(await panel()).toEqual({ runtime: "go", version: "1.25.4", reports: "none", series: [] })
		expect(executeQueryEngineMock).not.toHaveBeenCalled()
	})

	it("says the service reports when its only runtime metric is one no series reads", async () => {
		given({
			runtimes: [spans("nodejs", "v22.11.0", "nodejs")],
			metrics: [metric("nodejs.eventloop.delay.p99", "gauge")],
		})
		expect(await panel()).toEqual({
			runtime: "nodejs",
			version: "22.11.0",
			reports: "uncharted",
			series: [],
		})
		expect(executeQueryEngineMock).not.toHaveBeenCalled()
	})

	it("answers null when the metric list came back full without a name the card reads", async () => {
		const full = Arr.makeBy(1000, (index) => metric(`app.custom.metric_${index}`, "gauge"))
		given({ runtimes: [spans("go", "go1.25.4", "go")], metrics: full })
		expect(await panel()).toBeNull()
		// One short of the limit is the whole list: the service sends none.
		given({ runtimes: [spans("go", "go1.25.4", "go")], metrics: Arr.drop(full, 1) })
		expect(await panel()).toMatchObject({ runtime: "go", reports: "none" })
	})

	it("still reads the series when a full metric list holds a name the card reads", async () => {
		given({
			runtimes: [spans("go", "go1.25.4", "go")],
			metrics: [
				metric("go.goroutine.count", "sum"),
				...Arr.makeBy(999, (index) => metric(`app.custom.metric_${index}`, "gauge")),
			],
			values: { "go.goroutine.count": 240 },
		})
		expect(await panel()).toMatchObject({ reports: "charted", series: [{ id: "goroutines" }] })
	})

	it("says the service reports when the catalog lists a runtime metric with no point in the window", async () => {
		given({
			runtimes: [spans("go", "go1.25.4", "go")],
			metrics: [metric("go.memory.used", "sum")],
		})
		expect(await panel()).toEqual({ runtime: "go", version: "1.25.4", reports: "charted", series: [] })
	})

	it("drops a series whose metric has no points in the window", async () => {
		given({
			runtimes: [spans("go", "go1.25.4", "go")],
			metrics: [metric("go.memory.used", "sum"), metric("go.goroutine.count", "sum")],
			values: { "go.goroutine.count": 240 },
		})
		expect(Arr.map((await panel())?.series ?? [], (s) => s.id)).toEqual(["goroutines"])
	})

	it("answers null for a Bun process that the Node.js SDK reports as nodejs", async () => {
		given({
			runtimes: [spans("nodejs", "v24.3.0", "nodejs", "bun")],
			metrics: [metric("v8js.memory.heap.used", "gauge")],
			values: { "v8js.memory.heap.used": 64_000_000 },
		})
		expect(await panel()).toBeNull()
		expect(executeQueryEngineMock).not.toHaveBeenCalled()
	})

	it("answers null for a service with no known runtime, without reading any series", async () => {
		given({ runtimes: [], metrics: [metric("http.server.request.duration", "histogram")] })
		expect(await panel()).toBeNull()
		given({ runtimes: [spans("ruby", "3.3.0", "ruby")], metrics: [] })
		expect(await panel()).toBeNull()
		expect(executeQueryEngineMock).not.toHaveBeenCalled()
	})
})
