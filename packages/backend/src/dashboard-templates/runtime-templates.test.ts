import { assert, describe, expect, it } from "@effect/vitest"
import { Array as Arr, Option, Schema, String as Str } from "effect"
import { QueryBuilderQueryDraftSchema } from "@maple/domain/http"
import {
	RUNTIME_IDS,
	RUNTIME_METRICS,
	RUNTIMES,
	runtimeMetric,
	type RuntimeId,
} from "@maple/domain/runtime-metrics"
import { DASHBOARD_TEMPLATES } from "./index"
import { paramKey } from "./helpers"

// The runtime templates read metric names that instrumentation has renamed more than once. Every
// name a widget reads must be in the sourced catalog with the instrument the source creates, and
// a widget that reads two names must keep reading both.

const decodeDraft = Schema.decodeUnknownSync(QueryBuilderQueryDraftSchema)

interface MetricRead {
	readonly widget: string
	readonly name: string
	readonly type: string
	readonly isMonotonic: boolean
	readonly aggregation: string
}

const templateOf = (runtime: RuntimeId) =>
	Option.getOrThrow(Arr.findFirst(DASHBOARD_TEMPLATES, (t) => t.id === RUNTIMES[runtime].templateId))

const readsOf = (runtime: RuntimeId, service?: string): ReadonlyArray<MetricRead> =>
	Arr.flatMap(
		templateOf(runtime).build(service === undefined ? {} : { [paramKey("service_name")]: service })
			.widgets,
		(widget) =>
			Arr.flatMap(
				widget.dataSource.kind === "query" ? widget.dataSource.queries : [],
				(raw): ReadonlyArray<MetricRead> => {
					const draft = decodeDraft(raw)
					if (draft.dataSource !== "metrics") return []
					assert.isDefined(draft.metricName, widget.id)
					assert.isDefined(draft.metricType, widget.id)
					assert.isDefined(draft.isMonotonic, widget.id)
					return [
						{
							widget: widget.id,
							name: draft.metricName,
							type: draft.metricType,
							isMonotonic: draft.isMonotonic,
							aggregation: draft.aggregation,
						},
					]
				},
			),
	)

// What an axis can hold: a count aggregation counts observations whatever the metric measures.
const axisOf = (runtime: RuntimeId, read: MetricRead): string => {
	const unit = runtimeMetric(runtime, read.name)?.unit ?? "unknown"
	if (read.aggregation === "count") return "count"
	if (unit === "By" || unit === "bytes") return "bytes"
	return unit === "" || unit === "1" || Str.startsWith("{")(unit) ? "count" : unit
}

describe("runtime dashboard templates", () => {
	it.each(RUNTIME_IDS)(
		"%s reads only sourced metric names, as the instrument the source creates",
		(runtime) => {
			const reads = readsOf(runtime)
			expect(reads.length).toBeGreaterThan(0)
			Arr.forEach(reads, (read) => {
				const known = runtimeMetric(runtime, read.name)
				expect(
					known,
					`${runtime}/${read.widget}: ${read.name} is not in RUNTIME_METRICS`,
				).toBeDefined()
				expect(read.type, `${runtime}/${read.widget}: ${read.name}`).toBe(known?.type)
				expect(read.isMonotonic, `${runtime}/${read.widget}: ${read.name}`).toBe(known?.isMonotonic)
			})
		},
	)

	it.each(RUNTIME_IDS)(
		"%s reads a current convention name and is gated on the names its widgets read",
		(runtime) => {
			const current = Arr.map(
				Arr.filter(RUNTIME_METRICS[runtime], (m) => m.status === "semconv"),
				(m) => m.name,
			)
			const read = Arr.dedupe(Arr.map(readsOf(runtime), (entry) => entry.name))
			expect(Arr.some(read, (name) => Arr.contains(current, name))).toBe(true)
			// The gate is the reads: no widget waits on a name the gate ignores, and no name
			// opens the gate without a widget to draw it.
			expect(templateOf(runtime).anyOfMetricPrefixes).toEqual(read)
		},
	)

	// A family prefix opened the gate for a metric no widget reads: the template was "ready"
	// and drew nothing.
	it.each(RUNTIME_IDS)("%s is not ready on a catalog name that no widget reads", (runtime) => {
		const gate = templateOf(runtime).anyOfMetricPrefixes ?? []
		const opens = (name: string) => Arr.some(gate, (prefix) => Str.startsWith(prefix)(name))
		const read = Arr.map(readsOf(runtime), (entry) => entry.name)
		const unread = Arr.filter(
			Arr.map(RUNTIME_METRICS[runtime], (m) => m.name),
			(name) => !Arr.contains(read, name),
		)
		expect(Arr.filter(unread, opens), `${runtime} gate opens on unread names`).toEqual([])
		Arr.forEach(read, (name) => expect(opens(name), `${runtime}: ${name}`).toBe(true))
	})

	it("the Node.js template is not ready on the legacy millisecond lag gauge alone", () => {
		const gate = templateOf("nodejs").anyOfMetricPrefixes ?? []
		const opens = (name: string) => Arr.some(gate, (prefix) => Str.startsWith(prefix)(name))
		expect(opens("process.runtime.nodejs.eventloop.lag")).toBe(false)
		expect(opens("process.runtime.nodejs.event_loop.lag.max")).toBe(false)
		expect(opens("process.runtime.nodejs.memory.heap.used")).toBe(true)
	})

	it.each(RUNTIME_IDS)("%s draws the names of one widget on one axis", (runtime) => {
		const reads = readsOf(runtime)
		Arr.forEach(Arr.dedupe(Arr.map(reads, (read) => read.widget)), (widget) => {
			const axes = Arr.dedupe(
				Arr.map(
					Arr.filter(reads, (read) => read.widget === widget),
					(read) => axisOf(runtime, read),
				),
			)
			expect(axes, `${runtime}/${widget} mixes units`).toHaveLength(1)
		})
	})

	it.each(RUNTIME_IDS)(
		"%s groups every chart by service and instance, and scopes it to the service",
		(runtime) => {
			const built = templateOf(runtime).build({ [paramKey("service_name")]: "checkout" })
			Arr.forEach(built.widgets, (widget) =>
				Arr.forEach(widget.dataSource.kind === "query" ? widget.dataSource.queries : [], (raw) => {
					const draft = decodeDraft(raw)
					expect(draft.groupBy, `${runtime}/${widget.id}`).toEqual([
						"service.name",
						"resource.service.instance.id",
					])
					expect(draft.whereClause, `${runtime}/${widget.id}`).toContain(
						'service.name = "checkout"',
					)
				}),
			)
		},
	)
})

describe("the Go template reads the pause histogram for what it carries", () => {
	// `runtime.NewProducer` exports buckets, a count and a sum, with no max: a `max` reads 0.
	it("charts the GC pause as a percentile and titles it so", () => {
		const reads = Arr.filter(readsOf("go"), (read) => read.name === "go.memory.gc.pause.duration")
		expect(Arr.map(reads, (read) => [read.widget, read.type, read.aggregation])).toEqual([
			["gc-pause", "histogram", "p99"],
		])
		const widget = Option.getOrThrow(
			Arr.findFirst(templateOf("go").build({}).widgets, (w) => w.id === "gc-pause"),
		)
		expect(widget.display.title).toBe("GC Pause Time (p99)")
	})

	it("says the pause histogram needs the runtime producer on the metric reader", () => {
		const hint = templateOf("go").requirement?.hint ?? ""
		expect(hint).toContain("OTEL_GO_X_RUNTIME_METRICS_OPTIN")
		expect(hint).toContain("metric.WithProducer(runtime.NewProducer())")
	})
})

describe("the Node.js template reads the current names and the older ones", () => {
	// What each widget can draw for a service that sends only these names.
	const drawable = (names: ReadonlyArray<string>) =>
		Arr.dedupe(
			Arr.map(
				Arr.filter(readsOf("nodejs"), (read) => Arr.contains(names, read.name)),
				(read) => read.widget,
			),
		)

	it("draws every widget from what instrumentation-runtime-node sends today", () => {
		expect(
			drawable([
				"nodejs.eventloop.delay.max",
				"nodejs.eventloop.utilization",
				"v8js.memory.heap.used",
				"v8js.gc.duration",
				"v8js.resource.active",
			]),
		).toEqual([
			"event-loop-delay",
			"event-loop-utilization",
			"heap-used",
			"gc-pause",
			"gc-count",
			"active-resources",
		])
	})

	it("still draws from the name instrumentation-runtime-node sent before 0.9.0", () => {
		expect(drawable(["nodejs.event_loop.utilization"])).toEqual(["event-loop-utilization"])
	})

	it("still draws from the process.runtime.nodejs names that share a unit with the current ones", () => {
		expect(
			drawable(["process.runtime.nodejs.memory.heap.used", "process.runtime.nodejs.memory.gc.count"]),
		).toEqual(["heap-used", "gc-count"])
		expect(drawable(["process.runtime.nodejs.gc.count", "process.runtime.nodejs.handles"])).toEqual([
			"gc-count",
			"active-resources",
		])
	})

	it("labels each query with its metric name, so two names in one chart can be told apart", () => {
		const heap = Option.getOrThrow(
			Arr.findFirst(templateOf("nodejs").build({}).widgets, (widget) => widget.id === "heap-used"),
		)
		const drafts = Arr.map(heap.dataSource.kind === "query" ? heap.dataSource.queries : [], (raw) =>
			decodeDraft(raw),
		)
		expect(Arr.map(drafts, (draft) => [draft.name, draft.legend])).toEqual([
			["A", "v8js.memory.heap.used"],
			["B", "process.runtime.nodejs.memory.heap.used"],
		])
	})

	// The older lag gauges are in milliseconds and nanoseconds: on the seconds axis they would
	// read a thousand and a billion times high.
	it("keeps the older event loop lag names off the seconds axis", () => {
		const names = Arr.map(readsOf("nodejs"), (read) => read.name)
		expect(names).not.toContain("process.runtime.nodejs.eventloop.lag")
		expect(names).not.toContain("process.runtime.nodejs.event_loop.lag.max")
	})
})
