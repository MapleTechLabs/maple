import { describe, expect, it } from "@effect/vitest"
import { Array as Arr, String as Str } from "effect"
import {
	RUNTIME_IDS,
	RUNTIME_METRICS,
	RUNTIME_METRIC_SOURCES,
	RUNTIME_PANEL_SIZE,
	RUNTIMES,
	runtimeMetric,
	runtimeOfMetricNames,
	runtimeOfProduct,
	runtimePanelSeries,
	runtimeSeriesOf,
	serviceRuntimeIdentity,
	type ReportedMetric,
	type RuntimeId,
} from "./runtime-metrics"

// A service that reports exactly these catalog names, as the instrument the source creates.
const reporting = (runtime: RuntimeId, ...names: ReadonlyArray<string>): ReadonlyArray<ReportedMetric> =>
	Arr.map(names, (metricName) => ({
		metricName,
		metricType: runtimeMetric(runtime, metricName)?.type ?? "unknown",
	}))

const current = (runtime: RuntimeId) =>
	reporting(
		runtime,
		...Arr.map(
			Arr.filter(RUNTIME_METRICS[runtime], (m) => m.status === "semconv"),
			(m) => m.name,
		),
	)
const older = (runtime: RuntimeId) =>
	reporting(
		runtime,
		...Arr.map(
			Arr.filter(RUNTIME_METRICS[runtime], (m) => m.status === "older"),
			(m) => m.name,
		),
	)

const read = (runtime: RuntimeId, reported: ReadonlyArray<ReportedMetric>) =>
	Arr.map(runtimePanelSeries(runtime, reported), (s) => [s.id, s.metricName, s.aggregation, s.scale])

describe("the runtime metric catalog", () => {
	it.each(RUNTIME_IDS)("%s lists each name once, with a source and a unit", (runtime) => {
		const names = Arr.map(RUNTIME_METRICS[runtime], (m) => m.name)
		expect(Arr.dedupe(names)).toEqual(names)
		Arr.forEach(RUNTIME_METRICS[runtime], (m) => {
			expect(RUNTIME_METRIC_SOURCES[m.source].length, m.name).toBeGreaterThan(0)
			// Every name sits under a prefix the runtime is recognised by.
			expect(
				Arr.some(RUNTIMES[runtime].prefixes, (prefix) => Str.startsWith(prefix)(m.name)),
				m.name,
			).toBe(true)
		})
	})

	it.each(RUNTIME_IDS)("%s reads its service page series only from catalog names", (runtime) => {
		Arr.forEach(runtimeSeriesOf(runtime), (series) =>
			Arr.forEach(series.candidates, (candidate) =>
				expect(runtimeMetric(runtime, candidate.metric)?.name).toBe(candidate.metric),
			),
		)
	})
})

describe("the series the service page shows per runtime", () => {
	it("JVM: heap, the longest GC pause and threads", () => {
		expect(read("jvm", current("jvm"))).toEqual([
			["heap", "jvm.memory.used", "avg", 1],
			["gc-pause", "jvm.gc.duration", "max", 1],
			["threads", "jvm.thread.count", "avg", 1],
		])
		expect(runtimePanelSeries("jvm", current("jvm"))[0]).toMatchObject({
			where: 'attr.jvm.memory.type = "heap"',
			spaceAggregation: "sum",
			unit: "bytes",
			metricType: "sum",
		})
	})

	it("JVM on Java agent 1.x: the same three from the process.runtime.jvm names", () => {
		expect(read("jvm", older("jvm"))).toEqual([
			["heap", "process.runtime.jvm.memory.usage", "avg", 1],
			["gc-pause", "process.runtime.jvm.gc.duration", "max", 1],
			["threads", "process.runtime.jvm.threads.count", "avg", 1],
		])
		expect(runtimePanelSeries("jvm", older("jvm"))[0]?.where).toBe('attr.type = "heap"')
	})

	it("Node.js: heap, event loop delay and the longest GC pause", () => {
		expect(read("nodejs", current("nodejs"))).toEqual([
			["heap", "v8js.memory.heap.used", "avg", 1],
			["event-loop-delay", "nodejs.eventloop.delay.max", "max", 1],
			["gc-pause", "v8js.gc.duration", "max", 1],
		])
	})

	it("Node.js on the older names: lag is scaled to seconds, and utilization fills the third place", () => {
		expect(
			read(
				"nodejs",
				reporting(
					"nodejs",
					"process.runtime.nodejs.memory.heap.used",
					"process.runtime.nodejs.event_loop.lag.max",
					"nodejs.event_loop.utilization",
				),
			),
		).toEqual([
			["heap", "process.runtime.nodejs.memory.heap.used", "avg", 1],
			["event-loop-delay", "process.runtime.nodejs.event_loop.lag.max", "max", 1e-9],
			["event-loop-utilization", "nodejs.event_loop.utilization", "avg", 1],
		])
		expect(read("nodejs", reporting("nodejs", "process.runtime.nodejs.eventloop.lag"))).toEqual([
			["event-loop-delay", "process.runtime.nodejs.eventloop.lag", "max", 1e-3],
		])
	})

	it("Node.js sending both names reads the current one", () => {
		expect(
			read(
				"nodejs",
				reporting("nodejs", "process.runtime.nodejs.memory.heap.used", "v8js.memory.heap.used"),
			),
		).toEqual([["heap", "v8js.memory.heap.used", "avg", 1]])
	})

	it("Go: memory, goroutines and the p99 GC pause, or allocation rate without the opt-in pause", () => {
		expect(read("go", current("go"))).toEqual([
			["memory", "go.memory.used", "avg", 1],
			["goroutines", "go.goroutine.count", "avg", 1],
			["gc-pause", "go.memory.gc.pause.duration", "p99", 1],
		])
		expect(
			read("go", reporting("go", "go.memory.used", "go.goroutine.count", "go.memory.allocated")),
		).toEqual([
			["memory", "go.memory.used", "avg", 1],
			["goroutines", "go.goroutine.count", "avg", 1],
			["allocation-rate", "go.memory.allocated", "rate", 1],
		])
	})

	// The runtime producer exports the pause histogram as buckets with no max, which a `max`
	// reads as 0. The older name is a recorded histogram and keeps its max.
	it("Go: the pause is a percentile of the current histogram and the longest of the older one, each labelled", () => {
		const pause = (reported: ReadonlyArray<ReportedMetric>) =>
			Arr.map(
				Arr.filter(runtimePanelSeries("go", reported), (s) => s.id === "gc-pause"),
				(s) => [s.label, s.aggregation, Str.startsWith("The 99th percentile")(s.hint)],
			)
		expect(pause(current("go"))).toEqual([["GC pause (p99)", "p99", true]])
		expect(pause(older("go"))).toEqual([["GC pause", "max", false]])
	})

	it("Go on the deprecated names: the heap is labelled as the heap, and the pause is scaled", () => {
		const series = runtimePanelSeries("go", older("go"))
		expect(Arr.map(series, (s) => [s.label, s.metricName, s.scale])).toEqual([
			["Heap allocated", "process.runtime.go.mem.heap_alloc", 1],
			["Goroutines", "process.runtime.go.goroutines", 1],
			["GC pause", "process.runtime.go.gc.pause_ns", 1e-9],
		])
	})

	it(".NET: GC heap, the share of time in GC and thread pool threads, on either name family", () => {
		expect(read("dotnet", current("dotnet"))).toEqual([
			["heap", "dotnet.gc.last_collection.heap.size", "avg", 1],
			["gc-time", "dotnet.gc.pause.time", "rate", 1],
			["threads", "dotnet.thread_pool.thread.count", "avg", 1],
		])
		expect(read("dotnet", older("dotnet"))).toEqual([
			["heap", "process.runtime.dotnet.gc.heap.size", "avg", 1],
			["gc-time", "process.runtime.dotnet.gc.duration", "rate", 1e-9],
			["threads", "process.runtime.dotnet.thread_pool.threads.count", "avg", 1],
		])
	})

	it("Python: resident memory, GC collections and threads", () => {
		expect(read("python", [...current("python"), ...older("python")])).toEqual([
			["memory", "process.runtime.cpython.memory", "avg", 1],
			["gc-collections", "cpython.gc.collections", "rate", 1],
			["threads", "process.runtime.cpython.thread_count", "avg", 1],
		])
		expect(runtimePanelSeries("python", older("python"))[0]?.where).toBe('attr.type = "rss"')
	})

	it.each(RUNTIME_IDS)(
		"%s shows at most the panel's size and nothing for a service with no runtime metrics",
		(runtime) => {
			expect(
				runtimePanelSeries(runtime, [...current(runtime), ...older(runtime)]).length,
			).toBeLessThanOrEqual(RUNTIME_PANEL_SIZE)
			expect(runtimePanelSeries(runtime, [])).toEqual([])
			expect(
				runtimePanelSeries(runtime, [
					{ metricName: "http.server.request.duration", metricType: "histogram" },
				]),
			).toEqual([])
		},
	)

	it("reads a metric from the table it arrives in", () => {
		// The conventions call the V8 heap an UpDownCounter; instrumentation sends a gauge today.
		expect(
			runtimePanelSeries("nodejs", [{ metricName: "v8js.memory.heap.used", metricType: "sum" }])[0]
				?.metricType,
		).toBe("sum")
		expect(
			runtimePanelSeries("jvm", [
				{ metricName: "jvm.gc.duration", metricType: "exponential_histogram" },
			])[0]?.metricType,
		).toBe("exponential_histogram")
		// A rate needs a counter: the same name as a gauge has no increase to read.
		expect(
			runtimePanelSeries("python", [{ metricName: "cpython.gc.collections", metricType: "gauge" }]),
		).toEqual([])
	})
})

describe("which runtime a service runs on", () => {
	const spans = (runtimeName: string, runtimeVersion: string, sdkLanguage: string, count: number) => ({
		runtimeName,
		runtimeVersion,
		sdkLanguage,
		spans: count,
	})

	it("maps each product with runtime metrics, and none for the rest", () => {
		expect(runtimeOfProduct("java")).toBe("jvm")
		expect(runtimeOfProduct("nodejs")).toBe("nodejs")
		expect(runtimeOfProduct("go")).toBe("go")
		expect(runtimeOfProduct("dotnet")).toBe("dotnet")
		expect(runtimeOfProduct("python")).toBe("python")
		expect(runtimeOfProduct("ruby")).toBeNull()
		expect(runtimeOfProduct("bun")).toBeNull()
		expect(runtimeOfProduct(undefined)).toBeNull()
	})

	it("takes what the busiest spans name, with the version when there is one", () => {
		expect(serviceRuntimeIdentity([spans("nodejs", "22.11.0", "nodejs", 900)], [])).toEqual({
			runtime: "nodejs",
			version: "22.11.0",
		})
		// A rollout in progress reports two versions: neither is the service's version.
		expect(
			serviceRuntimeIdentity(
				[spans("nodejs", "22.11.0", "nodejs", 900), spans("nodejs", "20.18.0", "nodejs", 100)],
				[],
			),
		).toEqual({ runtime: "nodejs", version: "" })
	})

	// The stock Node.js SDK reports `nodejs` on Bun and Deno: only the executable tells them apart.
	it("does not take a Bun or Deno process on the Node.js SDK for Node.js", () => {
		const on = (executableName: string) =>
			serviceRuntimeIdentity(
				[{ ...spans("nodejs", "v24.3.0", "nodejs", 900), executableName }],
				["nodejs.eventloop.delay.max", "v8js.memory.heap.used"],
			)
		expect(on("bun")).toBeNull()
		expect(on("Deno")).toBeNull()
		expect(on("node")).toEqual({ runtime: "nodejs", version: "24.3.0" })
		expect(on("")).toEqual({ runtime: "nodejs", version: "24.3.0" })
	})

	it("falls back to the SDK language, then to the metric names", () => {
		expect(serviceRuntimeIdentity([spans("", "", "go", 10)], [])).toEqual({ runtime: "go", version: "" })
		// Go reports `go1.25.4`: the card shows the dotted version, once across environments.
		expect(
			serviceRuntimeIdentity(
				[spans("go", "go1.25.4", "go", 900), spans("go", "go1.25.4", "go", 100)],
				[],
			),
		).toEqual({ runtime: "go", version: "1.25.4" })
		expect(serviceRuntimeIdentity([], ["http.server.duration", "jvm.memory.used"])).toEqual({
			runtime: "jvm",
			version: "",
		})
		expect(runtimeOfMetricNames(["process.runtime.dotnet.gc.heap.size"])).toBe("dotnet")
		expect(runtimeOfMetricNames(["process.runtime.cpython.memory"])).toBe("python")
	})

	it("names no runtime for a service that reports none, or one with no metrics to chart", () => {
		expect(serviceRuntimeIdentity([], [])).toBeNull()
		expect(serviceRuntimeIdentity([], ["http.server.duration", "process.cpu.time"])).toBeNull()
		expect(serviceRuntimeIdentity([spans("ruby", "3.3.0", "ruby", 10)], [])).toBeNull()
		expect(runtimeOfMetricNames(["goose.migrations", "process.runtime.other"])).toBeNull()
	})
})
