import { Array as Arr, Option, Order, String as Str } from "effect"
import { normalizeRuntimeVersion, runtimeProductOnExecutable, type RuntimeProduct } from "./runtime-posture"
// Language runtime metrics: the names Maple reads per runtime, each with the instrumentation that
// emits it, and the few series the service page shows. Pure, so the templates, the API and the web
// bundle share it. Names were read from the sources below on 2026-12-17, never written from memory.

export const RUNTIME_IDS = ["jvm", "nodejs", "go", "dotnet", "python"] as const
export type RuntimeId = (typeof RUNTIME_IDS)[number]

/** Where a name was read: the conventions page, or the instrumentation source that creates it. */
export const RUNTIME_METRIC_SOURCES = {
	semconv: "OpenTelemetry semantic conventions v1.46.0, docs/runtime",
	javaAgent: "opentelemetry-java-instrumentation main, instrumentation/runtime-telemetry",
	javaAgent1: "opentelemetry-java-instrumentation v1.32.0, runtime-telemetry-java8 (renamed in 2.0.0)",
	nodeRuntime: "@opentelemetry/instrumentation-runtime-node 0.40.0, src/metrics",
	nodeRuntime08: "@opentelemetry/instrumentation-runtime-node 0.8.0 (renamed in 0.9.0)",
	splunkNode: "signalfx/splunk-otel-js main, src/metrics/index.ts",
	mapleTemplate: "Maple's Node.js template before 2026-12; OneUptime's server emits the first of them",
	goRuntime: "go.opentelemetry.io/contrib/instrumentation/runtime 0.73.0",
	goRuntimeDeprecated:
		"go.opentelemetry.io/contrib/instrumentation/runtime v0.60.0, internal/deprecatedruntime (default until 0.62.0, removed in 0.73.0)",
	dotnetBuiltIn: ".NET 9+ System.Runtime meter (dotnet/docs, built-in-metrics-runtime.md)",
	dotnetRuntime: "OpenTelemetry.Instrumentation.Runtime main, RuntimeMetrics.cs (below .NET 9)",
	pythonSystemMetrics: "opentelemetry-instrumentation-system-metrics 0.68b0.dev",
} as const
export type RuntimeMetricSource = keyof typeof RUNTIME_METRIC_SOURCES

export interface RuntimeMetric {
	readonly name: string
	/** The warehouse table its points land in, from the instrument the source creates. */
	readonly type: "gauge" | "sum" | "histogram"
	/** Sums only: a Counter (true) or an UpDownCounter (false). */
	readonly isMonotonic: boolean
	/** The unit the source declares. */
	readonly unit: string
	/** `semconv`: in the current conventions. `older`: emitted in the field under a name they do not list. */
	readonly status: "semconv" | "older"
	readonly source: RuntimeMetricSource
}

type Status = RuntimeMetric["status"]
const metric =
	(type: RuntimeMetric["type"], isMonotonic: boolean) =>
	(name: string, unit: string, status: Status, source: RuntimeMetricSource): RuntimeMetric => ({
		name,
		type,
		isMonotonic,
		unit,
		status,
		source,
	})
const gauge = metric("gauge", false)
const counter = metric("sum", true)
const upDown = metric("sum", false)
const histogram = metric("histogram", false)

// The conventions call `v8js.memory.heap.used` an UpDownCounter; the instrumentation still
// creates a gauge, and the catalog follows what arrives.
export const RUNTIME_METRICS = {
	jvm: [
		upDown("jvm.memory.used", "By", "semconv", "javaAgent"),
		upDown("jvm.memory.committed", "By", "semconv", "javaAgent"),
		histogram("jvm.gc.duration", "s", "semconv", "javaAgent"),
		upDown("jvm.thread.count", "{thread}", "semconv", "javaAgent"),
		upDown("jvm.class.count", "{class}", "semconv", "javaAgent"),
		gauge("jvm.cpu.recent_utilization", "1", "semconv", "javaAgent"),
		upDown("process.runtime.jvm.memory.usage", "By", "older", "javaAgent1"),
		upDown("process.runtime.jvm.memory.committed", "By", "older", "javaAgent1"),
		histogram("process.runtime.jvm.gc.duration", "s", "older", "javaAgent1"),
		upDown("process.runtime.jvm.threads.count", "{thread}", "older", "javaAgent1"),
		upDown("process.runtime.jvm.classes.current_loaded", "{class}", "older", "javaAgent1"),
		gauge("process.runtime.jvm.cpu.utilization", "1", "older", "javaAgent1"),
	],
	nodejs: [
		gauge("nodejs.eventloop.delay.max", "s", "semconv", "nodeRuntime"),
		gauge("nodejs.eventloop.delay.p99", "s", "semconv", "nodeRuntime"),
		gauge("nodejs.eventloop.utilization", "1", "semconv", "nodeRuntime"),
		histogram("v8js.gc.duration", "s", "semconv", "nodeRuntime"),
		gauge("v8js.memory.heap.used", "By", "semconv", "nodeRuntime"),
		gauge("v8js.resource.active", "{resource}", "semconv", "nodeRuntime"),
		gauge("nodejs.event_loop.utilization", "1", "older", "nodeRuntime08"),
		gauge("process.runtime.nodejs.memory.heap.used", "By", "older", "splunkNode"),
		gauge("process.runtime.nodejs.event_loop.lag.max", "ns", "older", "splunkNode"),
		counter("process.runtime.nodejs.memory.gc.count", "1", "older", "splunkNode"),
		gauge("process.runtime.nodejs.eventloop.lag", "ms", "older", "mapleTemplate"),
		counter("process.runtime.nodejs.gc.count", "{collections}", "older", "mapleTemplate"),
		gauge("process.runtime.nodejs.handles", "{handles}", "older", "mapleTemplate"),
	],
	go: [
		upDown("go.memory.used", "By", "semconv", "goRuntime"),
		counter("go.memory.allocated", "By", "semconv", "goRuntime"),
		upDown("go.memory.gc.goal", "By", "semconv", "goRuntime"),
		counter("go.memory.gc.cycles", "{gc_cycle}", "semconv", "goRuntime"),
		histogram("go.memory.gc.pause.duration", "s", "semconv", "goRuntime"),
		upDown("go.goroutine.count", "{goroutine}", "semconv", "goRuntime"),
		histogram("go.schedule.duration", "s", "semconv", "goRuntime"),
		upDown("process.runtime.go.mem.heap_alloc", "By", "older", "goRuntimeDeprecated"),
		upDown("process.runtime.go.goroutines", "", "older", "goRuntimeDeprecated"),
		counter("process.runtime.go.gc.count", "", "older", "goRuntimeDeprecated"),
		histogram("process.runtime.go.gc.pause_ns", "ns", "older", "goRuntimeDeprecated"),
	],
	dotnet: [
		upDown("dotnet.gc.last_collection.heap.size", "By", "semconv", "dotnetBuiltIn"),
		upDown("dotnet.gc.last_collection.memory.committed_size", "By", "semconv", "dotnetBuiltIn"),
		counter("dotnet.gc.collections", "{collection}", "semconv", "dotnetBuiltIn"),
		counter("dotnet.gc.heap.total_allocated", "By", "semconv", "dotnetBuiltIn"),
		counter("dotnet.gc.pause.time", "s", "semconv", "dotnetBuiltIn"),
		upDown("dotnet.thread_pool.thread.count", "{thread}", "semconv", "dotnetBuiltIn"),
		upDown("dotnet.thread_pool.queue.length", "{work_item}", "semconv", "dotnetBuiltIn"),
		counter("dotnet.exceptions", "{exception}", "semconv", "dotnetBuiltIn"),
		upDown("process.runtime.dotnet.gc.heap.size", "bytes", "older", "dotnetRuntime"),
		upDown("process.runtime.dotnet.gc.committed_memory.size", "bytes", "older", "dotnetRuntime"),
		counter("process.runtime.dotnet.gc.collections.count", "", "older", "dotnetRuntime"),
		counter("process.runtime.dotnet.gc.allocations.size", "bytes", "older", "dotnetRuntime"),
		counter("process.runtime.dotnet.gc.duration", "ns", "older", "dotnetRuntime"),
		upDown("process.runtime.dotnet.thread_pool.threads.count", "", "older", "dotnetRuntime"),
		upDown("process.runtime.dotnet.thread_pool.queue.length", "", "older", "dotnetRuntime"),
		counter("process.runtime.dotnet.exceptions.count", "", "older", "dotnetRuntime"),
	],
	// The instrumentation names its `process.runtime.*` metrics after `sys.implementation.name`;
	// only CPython's are read.
	python: [
		counter("cpython.gc.collections", "{collection}", "semconv", "pythonSystemMetrics"),
		counter("cpython.gc.collected_objects", "{object}", "semconv", "pythonSystemMetrics"),
		counter("cpython.gc.uncollectable_objects", "{object}", "semconv", "pythonSystemMetrics"),
		upDown("process.runtime.cpython.memory", "By", "older", "pythonSystemMetrics"),
		upDown("process.runtime.cpython.thread_count", "", "older", "pythonSystemMetrics"),
		gauge("process.runtime.cpython.cpu.utilization", "1", "older", "pythonSystemMetrics"),
	],
} as const satisfies Record<RuntimeId, ReadonlyArray<RuntimeMetric>>

/** The catalog entry of a name, whichever runtime lists it. */
export const runtimeMetric = (runtime: RuntimeId, name: string): RuntimeMetric | undefined =>
	Option.getOrUndefined(
		Arr.findFirst(
			RUNTIME_METRICS[runtime] satisfies ReadonlyArray<RuntimeMetric>,
			(m) => m.name === name,
		),
	)

/** Whether one of these names is a metric the runtime's catalog lists, charted or not. */
export const reportsRuntimeMetric = (runtime: RuntimeId, names: ReadonlyArray<string>): boolean =>
	Arr.some(names, (name) => runtimeMetric(runtime, name) !== undefined)

export interface RuntimeInfo {
	readonly label: string
	/** The dashboard template that charts the runtime in full. */
	readonly templateId: string
	/** Metric-name prefixes that mark the runtime, the current convention first. */
	readonly prefixes: ReadonlyArray<string>
	/** What sends the metrics, as one sentence for a service that sends none. */
	readonly onRamp: string
}

export const RUNTIMES = {
	jvm: {
		label: "JVM",
		templateId: "jvm-runtime",
		prefixes: ["jvm.", "process.runtime.jvm."],
		onRamp: "The OpenTelemetry Java agent sends them by default.",
	},
	nodejs: {
		label: "Node.js",
		templateId: "nodejs-runtime",
		prefixes: ["nodejs.", "v8js.", "process.runtime.nodejs."],
		onRamp: "@opentelemetry/instrumentation-runtime-node sends them, and @opentelemetry/auto-instrumentations-node includes it.",
	},
	go: {
		label: "Go",
		templateId: "go-runtime",
		prefixes: ["go.", "process.runtime.go."],
		onRamp: "go.opentelemetry.io/contrib/instrumentation/runtime sends them once the service calls runtime.Start(); its histograms also need metric.WithProducer(runtime.NewProducer()) on the metric reader.",
	},
	dotnet: {
		label: ".NET",
		templateId: "dotnet-runtime",
		prefixes: ["dotnet.", "process.runtime.dotnet."],
		onRamp: "OpenTelemetry.Instrumentation.Runtime sends them once the meter provider calls AddRuntimeInstrumentation().",
	},
	python: {
		label: "Python",
		templateId: "python-runtime",
		prefixes: ["cpython.", "process.runtime.cpython."],
		onRamp: "opentelemetry-instrumentation-system-metrics sends them.",
	},
} as const satisfies Record<RuntimeId, RuntimeInfo>

// Bun and Deno report as their own products and have no runtime metrics of their own to name.
const RUNTIME_OF_PRODUCT = {
	java: "jvm",
	nodejs: "nodejs",
	go: "go",
	dotnet: "dotnet",
	python: "python",
	ruby: null,
	php: null,
	bun: null,
	deno: null,
} as const satisfies Record<RuntimeProduct, RuntimeId | null>

/** The runtime a `RuntimeProduct` (from `process.runtime.name` or the SDK language) charts as. */
export const runtimeOfProduct = (product: RuntimeProduct | undefined): RuntimeId | null =>
	product === undefined ? null : RUNTIME_OF_PRODUCT[product]

/** The runtime whose metrics these names are, for a service whose spans name no runtime. */
export const runtimeOfMetricNames = (names: ReadonlyArray<string>): RuntimeId | null =>
	Option.getOrNull(
		Arr.findFirst(RUNTIME_IDS, (runtime) =>
			Arr.some(RUNTIMES[runtime].prefixes, (prefix) => Arr.some(names, Str.startsWith(prefix))),
		),
	)

/** A runtime a service's spans reported, as `service_runtimes_hourly` rolls it up. */
export interface ReportedRuntime {
	readonly runtimeName: string
	readonly runtimeVersion: string
	/** `process.executable.name`: a Node.js SDK on `bun` or `deno` is not Node.js. */
	readonly executableName?: string
	readonly sdkLanguage: string
	readonly spans: number
}

export interface ServiceRuntimeIdentity {
	readonly runtime: RuntimeId
	/** The one version its spans report, or "" for none or several (a rollout in progress). */
	readonly version: string
}

/**
 * The runtime a service runs on: what its busiest spans name, else what its metric names mark.
 * Null for a runtime with no metrics to chart (Ruby, PHP, Bun, Deno) and for a service that
 * names none.
 */
export const serviceRuntimeIdentity = (
	reported: ReadonlyArray<ReportedRuntime>,
	metricNames: ReadonlyArray<string>,
): ServiceRuntimeIdentity | null => {
	const known = Arr.filter(
		Arr.map(reported, (row) => ({
			row,
			product: runtimeProductOnExecutable(row.runtimeName, row.sdkLanguage, row.executableName ?? ""),
		})),
		(entry) => entry.product !== undefined,
	)
	const busiest = Option.getOrUndefined(
		Arr.head(
			Arr.sort(
				known,
				Order.flip(Order.mapInput(Order.Number, (e: (typeof known)[number]) => e.row.spans)),
			),
		),
	)
	// Spans that name a product are the answer even when it has no metrics: a Bun service that
	// also sends `nodejs.*` names is still Bun.
	if (busiest !== undefined) {
		const runtime = runtimeOfProduct(busiest.product)
		if (runtime === null) return null
		// `go1.25.4` and `v22.11.0` read as their dotted version.
		const sameProduct = Arr.filter(known, (entry) => entry.product === busiest.product)
		const versions = Arr.dedupe(
			Arr.flatMap(sameProduct, (entry): ReadonlyArray<string> => {
				const version = normalizeRuntimeVersion(entry.row.runtimeVersion)
				return version === undefined ? [] : [version]
			}),
		)
		return { runtime, version: versions.length === 1 ? (versions[0] ?? "") : "" }
	}
	const runtime = runtimeOfMetricNames(metricNames)
	return runtime === null ? null : { runtime, version: "" }
}

// THE SERVICE PAGE'S SERIES

export type RuntimeSeriesUnit = "bytes" | "seconds" | "count" | "ratio" | "bytes_per_second" | "per_second"

/** One name a series can be read from. A series takes its first candidate the service reports. */
export interface RuntimeSeriesCandidate {
	readonly metric: string
	/** How each reporting series reduces in a bucket; `rate` is per second, `p99` a histogram's estimate. */
	readonly aggregation: "avg" | "max" | "rate" | "p99"
	/** How the series of the service combine. Absent: the aggregation's own default. */
	readonly spaceAggregation?: "sum" | "max"
	/** A query-builder where clause on the metric's attributes. */
	readonly where?: string
	/** Multiplies the reported value into the series' unit (nanoseconds to seconds: 1e-9). */
	readonly scale?: number
	/** Replaces the series' label where the older name measures something narrower. */
	readonly label?: string
	/** Replaces the series' hint where this name is read with another statistic. */
	readonly hint?: string
}

export interface RuntimeSeries {
	readonly id: string
	readonly label: string
	/** What the number covers across attributes and instances. */
	readonly hint: string
	readonly unit: RuntimeSeriesUnit
	readonly candidates: ReadonlyArray<RuntimeSeriesCandidate>
}

const total = (metric: string, where = ""): RuntimeSeriesCandidate => ({
	metric,
	aggregation: "avg",
	spaceAggregation: "sum",
	where,
})
const worst = (metric: string, scale = 1): RuntimeSeriesCandidate => ({ metric, aggregation: "max", scale })

// A cumulative histogram's max covers the process lifetime, so the wording claims no interval.
const LONGEST_PAUSE =
	"The longest collection pause an instance reports. A runtime that reports running totals keeps its longest since the process started, so a pause from before the window can show."
const P99_PAUSE =
	"The 99th percentile of collection pauses in each interval, estimated from the histogram's buckets across instances."

/** Per runtime, in the order the service page prefers them: memory, collection, then concurrency. */
export const RUNTIME_SERIES = {
	jvm: [
		{
			id: "heap",
			label: "Heap used",
			hint: "Heap memory in use, summed over memory pools and instances.",
			unit: "bytes",
			candidates: [
				total("jvm.memory.used", 'attr.jvm.memory.type = "heap"'),
				total("process.runtime.jvm.memory.usage", 'attr.type = "heap"'),
			],
		},
		{
			id: "gc-pause",
			label: "GC pause",
			hint: LONGEST_PAUSE,
			unit: "seconds",
			candidates: [worst("jvm.gc.duration"), worst("process.runtime.jvm.gc.duration")],
		},
		{
			id: "threads",
			label: "Threads",
			hint: "Live platform threads, summed over instances.",
			unit: "count",
			candidates: [total("jvm.thread.count"), total("process.runtime.jvm.threads.count")],
		},
	],
	nodejs: [
		{
			id: "heap",
			label: "Heap used",
			hint: "V8 heap in use, summed over heap spaces and instances.",
			unit: "bytes",
			candidates: [total("v8js.memory.heap.used"), total("process.runtime.nodejs.memory.heap.used")],
		},
		{
			id: "event-loop-delay",
			label: "Event loop delay",
			hint: "The longest event loop delay in each interval, on any instance.",
			unit: "seconds",
			candidates: [
				worst("nodejs.eventloop.delay.max"),
				worst("process.runtime.nodejs.event_loop.lag.max", 1e-9),
				worst("process.runtime.nodejs.eventloop.lag", 1e-3),
			],
		},
		{
			id: "gc-pause",
			label: "GC pause",
			hint: LONGEST_PAUSE,
			unit: "seconds",
			candidates: [worst("v8js.gc.duration")],
		},
		{
			id: "event-loop-utilization",
			label: "Event loop utilization",
			hint: "The share of time the event loop was busy, on the busiest instance.",
			unit: "ratio",
			candidates: [
				{ metric: "nodejs.eventloop.utilization", aggregation: "avg", spaceAggregation: "max" },
				{ metric: "nodejs.event_loop.utilization", aggregation: "avg", spaceAggregation: "max" },
			],
		},
	],
	go: [
		{
			id: "memory",
			label: "Memory used",
			hint: "Memory the Go runtime uses, summed over memory types and instances.",
			unit: "bytes",
			candidates: [
				total("go.memory.used"),
				{ ...total("process.runtime.go.mem.heap_alloc"), label: "Heap allocated" },
			],
		},
		{
			id: "goroutines",
			label: "Goroutines",
			hint: "Live goroutines, summed over instances.",
			unit: "count",
			candidates: [total("go.goroutine.count"), total("process.runtime.go.goroutines")],
		},
		{
			// The runtime's own histogram is exported as buckets with no max, which a `max` would
			// read as 0. The older name is recorded pause by pause, with its max.
			id: "gc-pause",
			label: "GC pause (p99)",
			hint: P99_PAUSE,
			unit: "seconds",
			candidates: [
				{ metric: "go.memory.gc.pause.duration", aggregation: "p99" },
				{ ...worst("process.runtime.go.gc.pause_ns", 1e-9), label: "GC pause", hint: LONGEST_PAUSE },
			],
		},
		{
			id: "allocation-rate",
			label: "Allocation rate",
			hint: "Heap bytes allocated per second, summed over instances.",
			unit: "bytes_per_second",
			candidates: [{ metric: "go.memory.allocated", aggregation: "rate" }],
		},
	],
	dotnet: [
		{
			id: "heap",
			label: "GC heap",
			hint: "Managed heap size after the last collection, summed over generations and instances.",
			unit: "bytes",
			candidates: [
				total("dotnet.gc.last_collection.heap.size"),
				total("process.runtime.dotnet.gc.heap.size"),
			],
		},
		{
			id: "gc-time",
			label: "Time in GC",
			hint: "The share of time paused for collection, on the instance that paused most.",
			unit: "ratio",
			candidates: [
				{ metric: "dotnet.gc.pause.time", aggregation: "rate", spaceAggregation: "max" },
				{
					metric: "process.runtime.dotnet.gc.duration",
					aggregation: "rate",
					spaceAggregation: "max",
					scale: 1e-9,
				},
			],
		},
		{
			id: "threads",
			label: "Thread pool threads",
			hint: "Thread pool threads that exist, summed over instances.",
			unit: "count",
			candidates: [
				total("dotnet.thread_pool.thread.count"),
				total("process.runtime.dotnet.thread_pool.threads.count"),
			],
		},
	],
	python: [
		{
			id: "memory",
			label: "Memory (RSS)",
			hint: "Resident memory of the Python processes, summed over instances.",
			unit: "bytes",
			candidates: [total("process.runtime.cpython.memory", 'attr.type = "rss"')],
		},
		{
			id: "gc-collections",
			label: "GC collections",
			hint: "Collections per second, summed over generations and instances.",
			unit: "per_second",
			candidates: [{ metric: "cpython.gc.collections", aggregation: "rate" }],
		},
		{
			id: "threads",
			label: "Threads",
			hint: "Threads of the Python processes, summed over instances.",
			unit: "count",
			candidates: [total("process.runtime.cpython.thread_count")],
		},
	],
} as const satisfies Record<RuntimeId, ReadonlyArray<RuntimeSeries>>

/** A runtime's series, widened from the literal table. */
export const runtimeSeriesOf = (runtime: RuntimeId): ReadonlyArray<RuntimeSeries> => RUNTIME_SERIES[runtime]

/** How many series the service page shows: the first that have a reported candidate. */
export const RUNTIME_PANEL_SIZE = 3

/** A metric the service reported in the window, as the metric catalog lists it. */
export interface ReportedMetric {
	readonly metricName: string
	readonly metricType: string
}

type QueryMetricType = "gauge" | "sum" | "histogram" | "exponential_histogram"

/** A series resolved to the one metric it is read from. */
export interface RuntimePanelSeries {
	readonly id: string
	readonly label: string
	readonly hint: string
	readonly unit: RuntimeSeriesUnit
	readonly scale: number
	readonly metricName: string
	/** As the service reports it, which is the table to read. */
	readonly metricType: QueryMetricType
	readonly aggregation: RuntimeSeriesCandidate["aggregation"]
	readonly spaceAggregation: RuntimeSeriesCandidate["spaceAggregation"]
	readonly where: string
}

// A histogram arrives as either histogram kind; a gauge or counter may arrive as either scalar kind.
const REPORTED_AS = {
	histogram: ["histogram", "exponential_histogram"],
	gauge: ["gauge", "sum"],
	sum: ["sum", "gauge"],
} as const satisfies Record<RuntimeMetric["type"], ReadonlyArray<QueryMetricType>>

const RATE_AS: ReadonlyArray<QueryMetricType> = ["sum"]

const resolveCandidate = (
	runtime: RuntimeId,
	series: RuntimeSeries,
	candidate: RuntimeSeriesCandidate,
	reported: ReadonlyArray<ReportedMetric>,
): Option.Option<RuntimePanelSeries> =>
	Option.flatMap(Option.fromUndefinedOr(runtimeMetric(runtime, candidate.metric)), (known) =>
		Option.map(
			// The catalog's own kind first, so a name reported as two kinds reads the expected one.
			// A rate is only read off a counter: a gauge has no increase to divide.
			Arr.findFirst(candidate.aggregation === "rate" ? RATE_AS : REPORTED_AS[known.type], (type) =>
				Arr.some(reported, (m) => m.metricName === candidate.metric && m.metricType === type),
			),
			(metricType) => ({
				id: series.id,
				label: candidate.label ?? series.label,
				hint: candidate.hint ?? series.hint,
				unit: series.unit,
				scale: candidate.scale ?? 1,
				metricName: candidate.metric,
				metricType,
				aggregation: candidate.aggregation,
				spaceAggregation: candidate.spaceAggregation,
				where: candidate.where ?? "",
			}),
		),
	)

/**
 * The series the service page draws for a runtime: each from the first of its names the service
 * reports, and none for a series it reports no name of. Empty when it sends no runtime metrics.
 */
export const runtimePanelSeries = (
	runtime: RuntimeId,
	reported: ReadonlyArray<ReportedMetric>,
): ReadonlyArray<RuntimePanelSeries> =>
	Arr.take(
		Arr.getSomes(
			Arr.map(runtimeSeriesOf(runtime), (series) =>
				Arr.findFirst(series.candidates, (candidate) =>
					resolveCandidate(runtime, series, candidate, reported),
				),
			),
		),
		RUNTIME_PANEL_SIZE,
	)
