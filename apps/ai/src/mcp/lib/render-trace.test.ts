import { describe, expect, it } from "vitest"
import { SpanId } from "@maple/domain"
import type { SpanNode } from "@maple/query-engine/observability"
import { Array as Arr, Option, Schema, String as Str } from "effect"
import {
	buildTraceOverview,
	renderTraceOverview,
	type TraceOverviewInput,
	type TraceOverviewLog,
} from "./render-trace"
import { renderToolDoc } from "./tool-doc"

const decodeSpanId = Schema.decodeSync(SpanId)

function span(
	id: string,
	opts: Partial<Omit<SpanNode, "spanId" | "children">> & { children?: SpanNode[] } = {},
): SpanNode {
	return {
		spanId: decodeSpanId(id),
		parentSpanId: opts.parentSpanId ?? "",
		spanName: opts.spanName ?? id,
		...(opts.rawSpanName === undefined ? undefined : { rawSpanName: opts.rawSpanName }),
		serviceName: opts.serviceName ?? "svc",
		spanKind: opts.spanKind ?? "Internal",
		durationMs: opts.durationMs ?? 1,
		startTime: opts.startTime ?? "2026-01-01 00:00:00",
		statusCode: opts.statusCode ?? "Unset",
		statusMessage: opts.statusMessage ?? "",
		attributes: opts.attributes ?? {},
		resourceAttributes: opts.resourceAttributes ?? {},
		...(opts.orphan === undefined ? undefined : { orphan: opts.orphan }),
		...(opts.events === undefined ? undefined : { events: opts.events }),
		...(opts.sampleRate === undefined ? undefined : { sampleRate: opts.sampleRate }),
		children: opts.children ?? [],
	}
}

const base = {
	traceId: "trace-abc",
	serviceCount: 1,
	rootDurationMs: 100,
	logs: [] as TraceOverviewLog[],
}

/** The overview the handler builds, and the text the tool renders from it. */
const render = (input: TraceOverviewInput) => {
	const overview = buildTraceOverview(input)
	return { overview, text: renderToolDoc(renderTraceOverview(overview)) }
}

describe("renderTraceOverview", () => {
	it("renders every span with a copyable span id and no truncation note for small traces", () => {
		const spans = [span("root", { children: [span("child-1"), span("child-2")] })]
		const { text, overview } = render({ ...base, spanCount: 3, spans, budget: 100 })

		expect(overview.truncated).toBe(false)
		expect(text).not.toContain("Showing")
		expect(text).toContain("span=root")
		expect(text).toContain("span=child-1")
		expect(text).toContain("span=child-2")
	})

	it("bounds a large trace and emits a Showing N of M note + collapse markers", () => {
		const children = Array.from({ length: 20 }, (_, i) =>
			span(`b${i}`, { spanName: "batch", durationMs: 1 }),
		)
		const spans = [
			span("root", {
				durationMs: 100,
				spanKind: "Server",
				children: [span("hot", { durationMs: 90, children }), span("err", { statusCode: "Error" })],
			}),
		]
		const totalSpanCount = 1 + 1 + 20 + 1
		const { text, overview } = render({
			...base,
			spanCount: totalSpanCount,
			spans,
			budget: 5,
		})

		expect(overview.truncated).toBe(true)
		expect(text).toContain(`Showing ${overview.renderedSpanCount} of ${totalSpanCount} spans`)
		// The error span is always kept and labelled.
		expect(text).toContain("span=err")
		expect(text).toContain("[Error]")
		// Dropped children are summarised, not dumped.
		expect(text).toMatch(/… \+\d+ more spans/)
		// The rollup covers every span, not just the rendered ones.
		const rollup = overview.rollup ?? []
		expect(Option.getOrUndefined(Arr.findFirst(rollup, (r) => r.spanName === "batch"))).toMatchObject({
			count: 20,
			totalDurationMs: 20,
		})
		expect(Arr.reduce(rollup, 0, (n, r) => n + r.count)).toBe(totalSpanCount)
		expect(text).toContain(`Span names across all ${totalSpanCount} spans`)
	})

	it("shows the stored span name, resource attributes once per service, and unrecorded parent durations", () => {
		const resourceAttributes = { "service.version": "1.2.3" }
		const spans = [
			span("root", {
				spanName: "GET /users/:id",
				rawSpanName: "http.server GET",
				durationMs: 0,
				resourceAttributes,
				children: [span("child", { resourceAttributes, durationMs: 5 })],
			}),
		]
		const { text } = render({ ...base, spanCount: 2, spans, budget: 100 })
		expect(text).toContain('span_name="http.server GET", duration not recorded')
		expect(Arr.fromIterable(Str.matchAll(/service\.version="1\.2\.3"/g)(text))).toHaveLength(1)
		expect(text).toContain("`inspect_span` with a `span=` id lists every attribute")
	})

	it("says which window an empty read scanned", () => {
		const { text } = render({
			...base,
			spanCount: 0,
			spans: [],
			budget: 100,
			timestamp: "2026-06-02 10:00:00",
			scanned: { startTime: "2026-05-03 09:00:00", endTime: "2026-06-02 11:00:00", widened: true },
		})
		expect(text).toContain("scanned 2026-05-03 09:00:00 to 2026-06-02 11:00:00, widened")
	})

	it("renders related logs with a severity marker and span ref", () => {
		const spans = [span("root")]
		const logs: TraceOverviewLog[] = [
			{
				timestamp: "2026-06-02 10:00:00",
				severityText: "ERROR",
				serviceName: "api",
				body: "boom",
				spanId: "deadbeefcafef00d",
				keyAttributes: { "log.error": "connect ECONNREFUSED 10.0.0.1:5432" },
			},
			{
				timestamp: "2026-06-02 10:00:01",
				severityText: "info",
				serviceName: "api",
				body: "ok",
				spanId: "",
			},
		]
		const { text } = render({ ...base, spanCount: 1, spans, logs, budget: 100 })

		expect(text).toContain("Related Logs (2):")
		expect(text).toContain("● ") // ERROR marker
		expect(text).toContain("span=deadbeefcafef00d") // full span id, never a prefix
		// The cause the generic body hides, on its own line under the log.
		expect(text).toContain('\n    "log.error": "connect ECONNREFUSED 10.0.0.1:5432"')
	})
})

describe("renderTraceOverview errorsOnly", () => {
	it("says which policy pruned the tree", () => {
		const spans = [
			span("root", {
				children: [span("ok"), span("bad", { statusCode: "Error", statusMessage: "boom" })],
			}),
		]
		const { text, overview } = render({
			...base,
			spanCount: 3,
			spans,
			budget: 100,
			options: { errorsOnly: true },
		})
		expect(overview.renderedSpanCount).toBe(2)
		expect(text).toContain("error spans and their ancestors only")
		expect(text).toContain("bad")
		expect(text).not.toContain("ok —")
	})

	describe("the span cap", () => {
		const spans = [span("root", { children: [span("child")] })]
		const scanned = { startTime: "2026-01-01 00:00:00", endTime: "2026-01-01 02:00:00", widened: false }

		it("states spans read and spans stored, and keeps the cap out of the title's span count", () => {
			const { text, overview } = render({
				...base,
				spanCount: 5000,
				spans,
				budget: 100,
				capped: true,
				storedSpanCount: 81234,
				scanned,
			})
			expect(overview.spanCap).toEqual({
				readSpanCount: 5000,
				kept: "earliest",
				maxSpans: 5000,
				storedSpanCount: 81234,
			})
			expect(text).toContain("5000 of 81234 spans read")
			expect(text).toContain(
				"Note: This trace stores 81234 spans, more than the 5000 one read carries: the earliest 5000 spans from 2026-01-01 00:00:00 on were read.",
			)
			expect(text).toContain("cover only the spans read, not the whole trace")
			expect(text).not.toContain("5000 spans,")
		})

		it("says the total is unknown when the count did not finish", () => {
			const { text, overview } = render({ ...base, spanCount: 5000, spans, budget: 100, capped: true })
			expect(overview.spanCap).toEqual({ readSpanCount: 5000, kept: "earliest", maxSpans: 5000 })
			expect(text).toContain("5000 spans read, more stored")
			expect(text).toContain(
				"This trace stores more spans than the 5000 one read carries, and the total could not be counted: the earliest 5000 spans were read.",
			)
		})

		it("says the spans around the hint were kept only when the read says so", () => {
			const hinted = render({
				...base,
				spanCount: 5000,
				spans,
				budget: 100,
				capped: true,
				storedSpanCount: 9000,
				keptHintWindow: true,
			})
			expect(hinted.overview.spanCap?.kept).toBe("hinted_window")
			expect(hinted.text).toContain("only the 5000 spans within an hour of `timestamp` were read")
			// One span in the hinted hour reads as one span.
			const single = render({
				...base,
				spanCount: 1,
				spans: Arr.take(spans, 1),
				budget: 100,
				capped: true,
				storedSpanCount: 9000,
				keptHintWindow: true,
			})
			expect(single.text).toContain("only the 1 span within an hour of `timestamp` was read")
			// Fewer spans than the cap without the flag (a dropped row) is still the earliest.
			const short = render({ ...base, spanCount: 4999, spans, budget: 100, capped: true })
			expect(short.text).toContain("the earliest 4999 spans were read")
			expect(short.text).not.toContain("`timestamp`")
		})

		it("adds nothing for a trace that fits one read", () => {
			const { text, overview } = render({ ...base, spanCount: 2, spans, budget: 100, capped: false })
			expect(overview).not.toHaveProperty("spanCap")
			expect(text).toContain("2 spans, ")
			expect(text).not.toContain("Note:")
		})
	})

	describe("sampling", () => {
		it("states one rate for a trace sampled as a whole", () => {
			const spans = [span("root", { sampleRate: 10, children: [span("child", { sampleRate: 10 })] })]
			const { text, overview } = render({ ...base, spanCount: 2, spans, budget: 100 })
			expect(overview.sampling).toEqual({ sampledSpanCount: 2, minSampleRate: 10, maxSampleRate: 10 })
			expect(text).toContain(
				"Note: Sampled 1 in 10: this trace was kept by sampling and stands for about 10 like it.",
			)
			expect(text).toContain("Span counts here are stored spans, not weighted estimates.")
			// One rate for all: no per-span mark.
			expect(text).not.toContain("sampled 1 in")
		})

		it("states the range and marks each span when the weights differ", () => {
			const spans = [span("root", { sampleRate: 2, children: [span("rare", { sampleRate: 16 })] })]
			const { text, overview } = render({ ...base, spanCount: 2, spans, budget: 100 })
			expect(overview.sampling).toEqual({ sampledSpanCount: 2, minSampleRate: 2, maxSampleRate: 16 })
			expect(text).toContain(
				"Note: Sampled: 2 spans of those read carry a sampling weight, from 1 in 2 to 1 in 16",
			)
			expect(text).toContain("sampled 1 in 2")
			expect(text).toContain("sampled 1 in 16")
		})

		it("marks the one sampled span among unsampled ones", () => {
			const spans = [span("root", { children: [span("kept", { sampleRate: 4.0000001 })] })]
			const { text } = render({ ...base, spanCount: 2, spans, budget: 100 })
			expect(text).toContain(
				"Note: Sampled: 1 span of those read carries a sampling weight, from 1 in 4 to 1 in 4",
			)
			expect(text).toContain("sampled 1 in 4")
		})
	})

	describe("span events", () => {
		const events = {
			count: 12,
			names: ["retry", "retry", "exception", "cache.miss", "a", "b", "c", "d"],
			exceptionCount: 2,
			exception: { type: "TimeoutError", message: "upstream\ntimed out" },
		}

		it("shows the count, the first names and the first exception under the span", () => {
			const spans = [span("root", { children: [span("thrower", { events })] })]
			const { text, overview } = render({ ...base, spanCount: 2, spans, budget: 100 })
			expect(overview.events).toEqual({ spanCount: 1, eventCount: 12, exceptionCount: 2 })
			expect(text).toContain('events: 12 ["retry", "exception", "cache.miss", "a", …]')
			// Telemetry text stays on one quoted line.
			expect(text).toContain('exception (first of 2): "TimeoutError": "upstream timed out"')
			expect(text).toContain("Span events: 1 span of those read recorded 12 events (2 exceptions)")
			expect(text).toContain('inspect_span trace_id="trace-abc" span_id="thrower"')
		})

		it("counts the events of spans the overview collapsed", () => {
			const children = Array.from({ length: 30 }, (_, i) =>
				span(`quiet-${i}`, { events: { count: 1, names: ["tick"], exceptionCount: 0 } }),
			)
			const { overview } = render({
				...base,
				spanCount: 31,
				spans: [span("root", { children })],
				budget: 5,
			})
			expect(overview.truncated).toBe(true)
			expect(overview.events).toEqual({ spanCount: 30, eventCount: 30, exceptionCount: 0 })
		})

		it("prints a count without names, and an exception without a type, as such", () => {
			const spans = [
				span("root", {
					events: {
						count: 3,
						names: [],
						exceptionCount: 1,
						exception: { type: "", message: "boom" },
					},
				}),
			]
			const { text } = render({ ...base, spanCount: 1, spans, budget: 100 })
			expect(Str.split("\n")(text)).toContain("    events: 3")
			expect(text).toContain('exception: (no type): "boom"')
		})

		it("says the marks are unknown when the read failed", () => {
			const { text } = render({
				...base,
				spanCount: 1,
				spans: [span("root")],
				budget: 100,
				signalsRead: false,
			})
			expect(text).toContain("Note: Span events and sampling could not be read for this trace")
		})
	})

	describe("a missing root", () => {
		it("marks the orphans and says the trace has no root", () => {
			const spans = [
				span("left", { orphan: true, parentSpanId: "gone", children: [span("leaf")] }),
				span("right", { orphan: true, parentSpanId: "gone" }),
			]
			const { text, overview } = render({ ...base, spanCount: 3, spans, budget: 100 })
			expect(overview).toMatchObject({ rootMissing: true, orphanSpanCount: 2 })
			expect(text).toContain("(1 services, 3 spans, root span missing)")
			expect(text).toContain(
				"Note: The root span is missing: no span read is a trace root. The 2 top-level spans shown are orphans",
			)
			expect(text).toContain("every attribute of the first top-level span")
			expect(
				Arr.filter(Str.split("\n")(text), (line) => Str.includes("orphan: parent span=")(line)),
			).toHaveLength(2)
		})

		it("keeps the root's duration when only a subtree lost its parent", () => {
			const spans = [span("root"), span("stray", { orphan: true, parentSpanId: "gone" })]
			const { text, overview } = render({ ...base, spanCount: 2, spans, budget: 100 })
			expect(overview).not.toHaveProperty("rootMissing")
			expect(overview.orphanSpanCount).toBe(1)
			expect(text).toContain(
				"Note: 1 span names a parent that was not found among the spans read. It is shown as an extra root and marked `orphan`.",
			)
			expect(text).not.toContain("root span missing")
		})

		it("does not call the root missing on a capped trace: it may be past the cap", () => {
			const spans = [span("stray", { orphan: true, parentSpanId: "gone" })]
			const { text } = render({ ...base, spanCount: 5000, spans, budget: 100, capped: true })
			expect(text).toContain("root span not read")
			expect(text).toContain("Note: No span read is a trace root.")
			expect(text).toContain("The parent may be among the spans that were not read.")
			expect(text).not.toContain("root span is missing")
		})

		it("does not call the root missing when the trace's bounds could not be checked", () => {
			const spans = [span("stray", { orphan: true, parentSpanId: "gone" })]
			const { text, overview } = render({
				...base,
				spanCount: 1,
				spans,
				budget: 100,
				boundsUnchecked: true,
				timestamp: "2026-01-01 01:00:00",
				scanned: { startTime: "2026-01-01 00:00:00", endTime: "2026-01-01 02:00:00", widened: false },
			})
			expect(overview.boundsUnchecked).toBe(true)
			expect(text).toContain("root span not read")
			expect(text).toContain(
				"Only 2026-01-01 00:00:00 to 2026-01-01 02:00:00 was read and the trace's own bounds could not be checked, so the parent may be stored outside that window: call again without `timestamp` to read the whole trace.",
			)
		})
	})
})
