import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest"
import { Option, Schema, Array as Arr, String as Str } from "effect"
import { InspectSpanOutput, InspectTraceOutput, SearchLogsOutput } from "@maple/domain/mcp-outputs"
import {
	installFakeWarehouse,
	readsTraceSignals,
	readsTraceSpans,
	restoreWarehouse,
	type FixtureRule,
} from "./fake-warehouse"
import { makeEvalRuntime, markdown, runToolDirect, type EvalRuntime } from "./eval-runtime"
import {
	AI_SPAN_SPAN_ID,
	AI_SPAN_TRACE_ID,
	DEEP_TRACE_DEPTH,
	DEEP_TRACE_ID,
	LARGE_TRACE_SPAN_COUNT,
	makeDeepTraceSpans,
	makeAiSpanDetailRows,
	makeAiTraceSpanRows,
	makeAiTraceWindowRows,
	makeLargeTraceSpans,
	makePartialAiTraceSpanRows,
	makeSignalRows,
	makeSignalSpanDetailRows,
	makeSignalTraceSpans,
	makeSmallTraceSpans,
	makeSpanDetailRows,
	makeTraceLogs,
	MISSING_SPAN_ID,
	PARTIAL_AI_FIRST_SPAN_ID,
	PARTIAL_AI_SPAN_ID,
	PARTIAL_AI_TRACE_ID,
	PARTIAL_AI_TRACE_SPANS,
	SIGNAL_MISSING_ROOT_ID,
	SIGNAL_SPAN_ID,
	SIGNAL_TRACE_ID,
	SMALL_TRACE_ID,
	SPAN_DETAIL_SPAN_ID,
	SPAN_DETAIL_TRACE_ID,
} from "./fixtures"
import { FIXTURES, jsonDepth } from "./utils"

/** An AI span the point lookup finds, whose trace read carries every span of
 *  the trace and not it — the AI index lagging the raw spans. */
const LAGGED_AI_SPAN_ID = "e2e2e2e2e2e2e2e2"

/** A trace whose id is not 32 hex characters, and an AI span inside it. */
const NON_HEX_TRACE_ID = "trace-2026-08-19-checkout"
const NON_HEX_AI_SPAN_ID = "d1d1d1d1d1d1d1d1"

/** Traces past the 5,000 span read cap: one the count read answers for, one it fails on. */
const CAPPED_TRACE_ID = "cab0000000000000000000000000ca11"
const UNCOUNTED_TRACE_ID = "cab0000000000000000000000000ca12"
const CAPPED_STORED_SPANS = 81_234
const READ_CAP = 5_000
const isCapped = (sql: string) => Str.includes(CAPPED_TRACE_ID)(sql) || Str.includes(UNCOUNTED_TRACE_ID)(sql)

// Deterministic full-execution regression guards. These run the REAL tool handlers + renderer
// against a fake warehouse (no LLM: tool SELECTION is covered by the prediction evals; here we lock
// in the rendered OUTPUT). Fixtures route by the trace/span id literal baked into the compiled
// SQL (see fake-warehouse.ts), so one rule set serves every scenario.

const readsSpanLinks = (sql: string) => /\bfrom\s+span_links\b/i.test(sql)
const LINKING_TRACE_ID = "7d3e9a1c5b2f48d6a0c4e8f1b3d5a7c9"
const LINKING_SPAN_ID = "c4d5e6f7a8b9c0d1"
/** `spanLinkedFromQuery` rows: a consumer in another trace and a retry in the same one. */
const LINKING_ROWS = [
	{
		traceId: LINKING_TRACE_ID,
		spanId: LINKING_SPAN_ID,
		serviceName: "billing",
		spanName: "invoices.settle process",
		spanKind: "Consumer",
		timestamp: "2026-06-02 10:00:07.250",
		linkedSpanId: SIGNAL_SPAN_ID,
	},
	{
		traceId: SIGNAL_TRACE_ID,
		spanId: "e1f2a3b4c5d6e7f8",
		serviceName: "worker",
		spanName: "retry batch",
		spanKind: "Internal",
		timestamp: "2026-06-02 10:00:03.000",
		linkedSpanId: SIGNAL_SPAN_ID,
	},
]

/** How often the trace-bounds lookup ran — see the `traces` rule below. */
let traceWindowReads = 0

// Order matters — first match wins. Specific ids before the table fallbacks.
const regressionFixtures: FixtureRule[] = [
	// inspect_trace's per-span events and sampling: one trace has some, the rest have none.
	{
		match: readsTraceSignals,
		rows: (sql: string) => (Str.includes(SIGNAL_TRACE_ID)(sql) ? makeSignalRows() : []),
	},
	// inspect_span's reverse link lookup: two spans link to one span, none to another, and the
	// table is missing for a third. Ahead of the span id rules, which this SQL also matches.
	{
		match: (sql) => readsSpanLinks(sql) && Str.includes(AI_SPAN_SPAN_ID)(sql),
		failure: { message: "Unknown table expression identifier 'span_links'", type: "UNKNOWN_TABLE" },
	},
	{
		match: readsSpanLinks,
		rows: (sql: string) => (Str.includes(SIGNAL_SPAN_ID)(sql) ? LINKING_ROWS : []),
	},
	{ match: (sql) => Str.includes(SIGNAL_SPAN_ID)(sql), rows: makeSignalSpanDetailRows() },
	// A trace past the read cap: the count read answers for one and runs out of time on the other.
	{
		match: (sql) => Str.includes(" AS spanCount")(sql) && Str.includes(CAPPED_TRACE_ID)(sql),
		rows: [{ spanCount: CAPPED_STORED_SPANS }],
	},
	{
		match: (sql) => Str.includes(" AS spanCount")(sql) && Str.includes(UNCOUNTED_TRACE_ID)(sql),
		failure: { message: "Timeout exceeded: elapsed 5.1 seconds", type: "TIMEOUT_EXCEEDED" },
	},
	// One sentinel row past the cap, as the hierarchy read returns for such a trace.
	{ match: (sql) => isCapped(sql) && readsTraceSpans(sql), rows: makeLargeTraceSpans(READ_CAP + 1) },
	{
		match: (sql) => Str.includes(SIGNAL_TRACE_ID)(sql) && readsTraceSpans(sql),
		rows: makeSignalTraceSpans(),
	},
	// inspect_span without a timestamp first reads the trace's bounds off `trace_index` alone.
	{
		match: (sql) => /\bfrom\s+trace_index\b/i.test(sql) && !/\bfrom\s+traces\b/i.test(sql),
		rows: (sql: string) => {
			const traceId = /TraceId = '([^']+)'/.exec(sql)?.[1] ?? ""
			return [{ traceId, timestamp: "2026-06-02 10:00:00", endTimestamp: "2026-06-02 10:00:05" }]
		},
	},
	// inspect_span not-found: point lookup whose span id has no row.
	{ match: (sql) => Str.includes(MISSING_SPAN_ID)(sql), rows: [] },
	// inspect_span found: point lookup returns one fully-attributed row.
	{ match: (sql) => Str.includes(SPAN_DETAIL_SPAN_ID)(sql), rows: makeSpanDetailRows() },
	// A span_name breakdown over raw spans, once its window fits the span budget.
	{
		match: (sql) => /\bfrom\s+traces\b/i.test(sql) && Str.includes("AS apdexScore")(sql),
		rows: [
			{
				name: "checkout",
				count: 5,
				spanCount: 5,
				avgDuration: 0,
				p50Duration: 0,
				p95Duration: 0,
				p99Duration: 0,
				errorRate: 0,
				satisfiedCount: 0,
				toleratingCount: 0,
				apdexScore: 0,
			},
		],
	},
	// The trace's own bounds, which `inspect_span` resolves before the AI read
	// when — and only when — the caller passed no timestamp. The one query over
	// `traces` that counts the trace's spans, counted so the skip is testable.
	{
		match: (sql) => {
			const hit = /\bfrom\s+traces\b/i.test(sql) && Str.includes("spanCount")(sql)
			if (hit) traceWindowReads += 1
			return hit
		},
		rows: makeAiTraceWindowRows(),
	},
	// An AI span: the point lookup names the span id, the trace read that
	// decodes it names only the trace — so the ids tell the two reads apart.
	{
		match: (sql) => Str.includes(LAGGED_AI_SPAN_ID)(sql),
		rows: makeAiSpanDetailRows(LAGGED_AI_SPAN_ID, AI_SPAN_TRACE_ID),
	},
	{ match: (sql) => Str.includes(AI_SPAN_SPAN_ID)(sql), rows: makeAiSpanDetailRows() },
	{ match: (sql) => Str.includes(AI_SPAN_TRACE_ID)(sql), rows: makeAiTraceSpanRows() },
	{
		match: (sql) => Str.includes(PARTIAL_AI_SPAN_ID)(sql),
		rows: makeAiSpanDetailRows(PARTIAL_AI_SPAN_ID, PARTIAL_AI_TRACE_ID),
	},
	{
		match: (sql) => Str.includes(PARTIAL_AI_FIRST_SPAN_ID)(sql),
		rows: makeAiSpanDetailRows(PARTIAL_AI_FIRST_SPAN_ID, PARTIAL_AI_TRACE_ID),
	},
	{ match: (sql) => Str.includes(PARTIAL_AI_TRACE_ID)(sql), rows: makePartialAiTraceSpanRows() },
	// An AI span whose trace id is not the 32-hex shape the AI reads require.
	{
		match: (sql) => Str.includes(NON_HEX_AI_SPAN_ID)(sql),
		rows: makeAiSpanDetailRows(NON_HEX_AI_SPAN_ID, NON_HEX_TRACE_ID),
	},
	// Small trace (≤ overview budget) → renders in full.
	{
		match: (sql) => Str.includes(SMALL_TRACE_ID)(sql) && readsTraceSpans(sql),
		rows: makeSmallTraceSpans(),
	},
	{ match: (sql) => Str.includes(DEEP_TRACE_ID)(sql) && readsTraceSpans(sql), rows: makeDeepTraceSpans() },
	// Large trace (> budget) → bounded overview. Fallback for any other span tree.
	{ match: (sql) => readsTraceSpans(sql), rows: makeLargeTraceSpans() },
	// The span budget's per-service volume: 100M spans an hour, so a raw-span breakdown fits 2 hours.
	{
		match: (sql) => Str.includes("firstHourSpanCount")(sql),
		rows: (sql: string) => {
			const [start, end] = Arr.map(
				Arr.fromIterable(Str.matchAll(/'(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d)'/g)(sql)),
				(m) => Date.parse(`${m[1]}Z`),
			)
			const hours = start === undefined || end === undefined ? 0 : (end - start) / 3_600_000
			return [
				{
					serviceName: FIXTURES.service,
					spanCount: hours * 100_000_000,
					firstHourSpanCount: 0,
					lastHourSpanCount: 0,
				},
			]
		},
	},
	// search_logs' total, read alongside the page.
	{ match: (sql) => /\bfrom\s+logs\b/i.test(sql) && /\bAS\s+total\b/i.test(sql), rows: [{ total: 3 }] },
	{ match: (sql) => /\bfrom\s+logs\b/i.test(sql), rows: makeTraceLogs() },
]

let rt: EvalRuntime

/** SQL the warehouse aborts on rather than answering with rows — a 413 is a
 *  driver failure, not a row set. */
let responseTooLargeFor: (sql: string) => boolean = () => false

beforeAll(() => {
	installFakeWarehouse(regressionFixtures, (sql) => responseTooLargeFor(sql))
	rt = makeEvalRuntime()
})

afterEach(() => {
	responseTooLargeFor = () => false
})

afterAll(async () => {
	restoreWarehouse()
	await rt.dispose()
})

describe("inspect_trace bounded-overview rendering", () => {
	it("renders a small trace in full (no truncation note)", async () => {
		const result = await runToolDirect(rt, "inspect_trace", { trace_id: SMALL_TRACE_ID })
		const text = markdown(result)
		expect(text).not.toContain("Showing")
		expect(text).toContain("GET /api/orders")
		// Span ids are surfaced at the end of each line for follow-up lookups.
		expect(text).toContain("span=")
	})

	it("caps a large trace and keeps the error span + omitted marker", async () => {
		const result = await runToolDirect(rt, "inspect_trace", { trace_id: FIXTURES.traceId })
		const text = markdown(result)
		expect(text).toContain(`of ${LARGE_TRACE_SPAN_COUNT} spans (errors and longest first)`)
		// The single error span survives selection even though it's low-duration.
		expect(text).toContain("[Error]")
		expect(text).toContain("db.query users")
		// Dropped siblings are surfaced, not silently hidden.
		expect(text).toContain("more spans")
		// Full span ids remain available for inspect_span pivots.
		expect(text).toContain("span=")
		// The structured tree is the bounded overview, not the full trace.
		const output = Schema.decodeUnknownSync(InspectTraceOutput)(result.structuredContent)
		expect(output.truncated).toBe(true)
		expect(output.totalSpanCount).toBe(LARGE_TRACE_SPAN_COUNT)
		expect(output.omitted.length).toBeGreaterThan(0)
	})

	it("keeps a 60-level trace's structured output shallow, with every parent link", async () => {
		const result = await runToolDirect(rt, "inspect_trace", { trace_id: DEEP_TRACE_ID, max_spans: 300 })
		expect(jsonDepth(result.structuredContent)).toBeLessThanOrEqual(12)
		const output = Schema.decodeUnknownSync(InspectTraceOutput)(result.structuredContent)
		const spans = output.spans
		expect(Arr.map(spans, (s) => s.depth)).toEqual(Array.from({ length: DEEP_TRACE_DEPTH }, (_, i) => i))
		expect(Arr.map(spans.slice(1), (s) => s.parentSpanId)).toEqual(
			Arr.map(spans.slice(0, -1), (s) => s.spanId),
		)
		// The text still draws the whole chain, deepest error included.
		expect(markdown(result)).toContain(`level-${DEEP_TRACE_DEPTH - 1}`)
	})
})

describe("inspect_trace events, sampling and a missing root", () => {
	it("marks the spans with events, the orphans and the sampling weight", async () => {
		const result = await runToolDirect(rt, "inspect_trace", { trace_id: SIGNAL_TRACE_ID })
		const text = markdown(result)
		const output = Schema.decodeUnknownSync(InspectTraceOutput)(result.structuredContent)
		expect(text).toContain("3 spans, root span missing")
		expect(text).toContain("Note: Sampled 1 in 4")
		expect(text).toContain("Note: The root span is missing: no span read is a trace root.")
		expect(text).toContain(`orphan: parent span="${SIGNAL_MISSING_ROOT_ID}" not found`)
		expect(text).toContain('events: 3 ["batch.received", "retry", "exception"]')
		expect(text).toContain('exception: "TimeoutError": "queue visibility timeout"')
		expect(text).toContain("Span events: 1 span of those read recorded 3 events (1 exception)")
		// The span that threw is not the first step's root, so it gets its own.
		expect(text).toContain(`inspect_span trace_id="${SIGNAL_TRACE_ID}" span_id="${SIGNAL_SPAN_ID}"`)
		expect(output).toMatchObject({
			rootMissing: true,
			orphanSpanCount: 2,
			signalsRead: true,
			sampling: { sampledSpanCount: 3, minSampleRate: 4, maxSampleRate: 4 },
			events: { spanCount: 1, eventCount: 3, exceptionCount: 1 },
		})
		expect(output).not.toHaveProperty("spanCap")
		expect(Arr.map(output.spans, (span) => span.orphan)).toEqual([true, true, undefined])
	})

	it("states spans read and spans stored for a trace past the read cap", async () => {
		const result = await runToolDirect(rt, "inspect_trace", { trace_id: CAPPED_TRACE_ID })
		const text = markdown(result)
		const output = Schema.decodeUnknownSync(InspectTraceOutput)(result.structuredContent)
		expect(output.spanCount).toBe(READ_CAP)
		expect(output.spanCap).toEqual({
			readSpanCount: READ_CAP,
			kept: "earliest",
			maxSpans: READ_CAP,
			storedSpanCount: CAPPED_STORED_SPANS,
		})
		expect(text).toContain(`${READ_CAP} of ${CAPPED_STORED_SPANS} spans read`)
		expect(text).toContain(
			`Note: This trace stores ${CAPPED_STORED_SPANS} spans, more than the ${READ_CAP} one read carries: the earliest ${READ_CAP} spans from `,
		)
		expect(text).toContain(`Span names across the ${READ_CAP} spans read`)
		// The overview's own cut is still stated, against the spans read.
		expect(text).toContain(`of ${READ_CAP} spans (errors and longest first)`)
	})

	it("says the total is unknown when the count of a capped trace does not finish", async () => {
		const result = await runToolDirect(rt, "inspect_trace", { trace_id: UNCOUNTED_TRACE_ID })
		const text = markdown(result)
		const output = Schema.decodeUnknownSync(InspectTraceOutput)(result.structuredContent)
		expect(output.spanCap).toEqual({ readSpanCount: READ_CAP, kept: "earliest", maxSpans: READ_CAP })
		expect(text).toContain(`${READ_CAP} spans read, more stored`)
		expect(text).toContain("the total could not be counted")
	})

	it("says nothing about events, sampling or orphans for a plain trace", async () => {
		const result = await runToolDirect(rt, "inspect_trace", { trace_id: SMALL_TRACE_ID })
		const text = markdown(result)
		expect(text).not.toContain("Note:")
		expect(text).not.toContain("events:")
		expect(text).not.toContain("orphan")
		const output = Schema.decodeUnknownSync(InspectTraceOutput)(result.structuredContent)
		expect(output.signalsRead).toBe(true)
		expect(output).not.toHaveProperty("sampling")
		expect(output).not.toHaveProperty("events")
		expect(output).not.toHaveProperty("rootMissing")
	})
})

/** Runs inspect_span and returns the rendered text beside the structured output. */
const inspectSpan = async (params: Record<string, unknown>) => {
	const result = await runToolDirect(rt, "inspect_span", params)
	return {
		result,
		text: markdown(result),
		output: Schema.decodeUnknownSync(InspectSpanOutput)(result.structuredContent),
	}
}

describe("inspect_span drill-down", () => {
	it("returns the full attribute set for a known span", async () => {
		const result = await runToolDirect(rt, "inspect_span", {
			trace_id: SPAN_DETAIL_TRACE_ID,
			span_id: SPAN_DETAIL_SPAN_ID,
		})
		const text = markdown(result)
		expect(text).toContain("http.method")
		expect(text).toContain("POST")
		expect(text).toContain("/api/checkout")
		expect(text).not.toContain("AI agent span")
	})

	it("lists the span's events, links, scope and sampling, and points at its pod", async () => {
		const { text, output } = await inspectSpan({ trace_id: SIGNAL_TRACE_ID, span_id: SIGNAL_SPAN_ID })
		expect(output.eventCount).toBe(3)
		expect(Arr.map(output.events ?? [], (event) => [event.name, event.offsetMs])).toEqual([
			["batch.received", 5],
			["retry", 12],
			["exception", 30],
		])
		expect(output.links).toEqual([
			{
				traceId: SPAN_DETAIL_TRACE_ID,
				spanId: SPAN_DETAIL_SPAN_ID,
				attributes: { "messaging.message.id": "m-1" },
			},
		])
		expect(output.scope).toEqual({ name: "@acme/queue", version: "1.2.0" })
		expect(output.sampleRate).toBe(4)
		// `host.name` is the pod's own hostname here, so only the pod and its node are offered.
		expect(output.infra).toEqual([
			{ kind: "pod", name: "worker-7c9f-x2x", namespace: "jobs" },
			{ kind: "node", name: "node-a" },
		])
		expect(text).toContain("### Events (3)")
		expect(text).toContain('+30.0ms "exception"')
		expect(text).toContain('"exception.message": "queue visibility timeout"')
		expect(text).toContain("### Links (1)")
		expect(text).toContain('Scope: "@acme/queue 1.2.0"')
		expect(text).toContain("Sampled: 1 in 4")
		// The registry drops a next call its target tool's schema rejects: these survived it.
		expect(text).toContain(
			'inspect_infra kind="pod" name="worker-7c9f-x2x" namespace="jobs" start_time="2026-06-02 09:45:00" end_time="2026-06-02 10:15:00"',
		)
		expect(text).toContain('inspect_infra kind="node" name="node-a"')
		expect(text).toContain(
			`inspect_span trace_id="${SPAN_DETAIL_TRACE_ID}" span_id="${SPAN_DETAIL_SPAN_ID}"`,
		)
	})

	it("lists the spans that link to the span, newest first, each with a way in", async () => {
		const { text, output } = await inspectSpan({ trace_id: SIGNAL_TRACE_ID, span_id: SIGNAL_SPAN_ID })
		expect(output.linkedFrom).toEqual([
			{
				traceId: LINKING_TRACE_ID,
				spanId: LINKING_SPAN_ID,
				serviceName: "billing",
				spanName: "invoices.settle process",
				spanKind: "Consumer",
				startTime: "2026-06-02 10:00:07.250",
			},
			{
				traceId: SIGNAL_TRACE_ID,
				spanId: "e1f2a3b4c5d6e7f8",
				serviceName: "worker",
				spanName: "retry batch",
				spanKind: "Internal",
				startTime: "2026-06-02 10:00:03.000",
			},
		])
		expect(output).not.toHaveProperty("linkedFromTruncated")
		expect(text).toContain("### Linked from (2)")
		expect(text).toContain(
			`trace="${LINKING_TRACE_ID}" span="${LINKING_SPAN_ID}" started=2026-06-02 10:00:07.250 service="billing"`,
		)
		expect(text).toContain("(same trace)")
		expect(text).toContain(
			`inspect_span trace_id="${LINKING_TRACE_ID}" span_id="${LINKING_SPAN_ID}" timestamp="2026-06-02 10:00:07"`,
		)
	})

	it("says a span nothing links to has none, and draws no section for it", async () => {
		const { text, output } = await inspectSpan({
			trace_id: SPAN_DETAIL_TRACE_ID,
			span_id: SPAN_DETAIL_SPAN_ID,
		})
		expect(output.linkedFrom).toEqual([])
		expect(text).not.toContain("Linked from")
	})

	it("still answers when the reverse lookup cannot be read, leaving the list out", async () => {
		const { result, output } = await inspectSpan({ trace_id: AI_SPAN_TRACE_ID, span_id: AI_SPAN_SPAN_ID })
		expect(result.isError).not.toBe(true)
		expect(output.found).toBe(true)
		expect(output).not.toHaveProperty("linkedFrom")
	})

	it("looks up no linking spans for a span that was not found", async () => {
		const { output } = await inspectSpan({ trace_id: SPAN_DETAIL_TRACE_ID, span_id: MISSING_SPAN_ID })
		expect(output.found).toBe(false)
		expect(output).not.toHaveProperty("linkedFrom")
	})

	it("reports a friendly message for an unknown span (no crash)", async () => {
		const result = await runToolDirect(rt, "inspect_span", {
			trace_id: SPAN_DETAIL_TRACE_ID,
			span_id: MISSING_SPAN_ID,
		})
		const text = markdown(result)
		expect(Str.toLowerCase(text)).toContain("not found")
	})

	// An AI agent span is read twice: the point lookup for its raw attributes,
	// and its own trace for the conversation the attributes encode.
	it("decodes an AI span's messages and tool calls above the raw attributes", async () => {
		const result = await runToolDirect(rt, "inspect_span", {
			trace_id: AI_SPAN_TRACE_ID,
			span_id: AI_SPAN_SPAN_ID,
		})
		const text = markdown(result)
		expect(text).toContain("why is checkout failing?")
		// The call's result is captured on the tool span, not on this one.
		expect(text).toContain("table orders does not exist")
		// The raw maps are still there, and still below the decoded view.
		expect(Option.getOrThrow(Str.indexOf("why is checkout failing?")(text))).toBeLessThan(
			Option.getOrThrow(Str.indexOf('"gen_ai.request.model"')(text)),
		)
		expect(text).toContain('get_agent_session session_id="wrun_01KZEVAL"')
	})

	// The decode is an add-on to the raw attributes: a trace too large to read
	// costs the decoded view and nothing else.
	it("keeps the raw attributes when the decode read is refused as too large", async () => {
		// Only the decode's span read is refused; the trace-bounds read (`spanCount`) still answers.
		responseTooLargeFor = (sql) =>
			readsTraceSpans(sql) &&
			Str.includes(AI_SPAN_TRACE_ID)(sql) &&
			!Str.includes(AI_SPAN_SPAN_ID)(sql) &&
			!Str.includes("AS spanCount")(sql)
		const { result, output } = await inspectSpan({ trace_id: AI_SPAN_TRACE_ID, span_id: AI_SPAN_SPAN_ID })
		expect(result.isError).toBeUndefined()
		expect(output.ai?._tag).toBe("undecoded")
		expect(output.attributes["gen_ai.request.model"]).toBeDefined()
	})

	// A trace bigger than one read is the case where "not an AI span" and "not
	// decoded" have to be told apart: the raw attributes still answer.
	it("falls back to the raw view when the span is past the trace read's first page", async () => {
		const { text, output } = await inspectSpan({
			trace_id: PARTIAL_AI_TRACE_ID,
			span_id: PARTIAL_AI_SPAN_ID,
		})
		expect(text).toContain(`only the first ${PARTIAL_AI_TRACE_SPANS - 1} spans of trace`)
		expect(output.ai?._tag).toBe("partial")
		expect(output.found).toBe(true)
	})

	// The same trace, with the span ON its first page: it decodes, but a call
	// whose tool span is past the page renders as "not captured" — and only the
	// note tells that apart from a result the span never recorded.
	it("decodes a span on the first page of a partial trace, saying the rest was not read", async () => {
		const { text, output } = await inspectSpan({
			trace_id: PARTIAL_AI_TRACE_ID,
			span_id: PARTIAL_AI_FIRST_SPAN_ID,
		})
		expect(output.ai?._tag).toBe("decoded")
		expect(text).toContain(`Only the first ${PARTIAL_AI_TRACE_SPANS - 1} spans of the trace were read`)
		expect(text).toContain("result: not captured")
	})

	// The decode is keyed on the trace and must be bounded, but a caller who
	// passed a timestamp has already named an instant inside it: the pad around
	// that instant is the window, and the lookup over `traces` never runs.
	it("skips the trace-bounds lookup when the caller passed a timestamp", async () => {
		const before = traceWindowReads
		const { output } = await inspectSpan({
			trace_id: AI_SPAN_TRACE_ID,
			span_id: AI_SPAN_SPAN_ID,
			timestamp: "2026-08-19T10:00:00Z",
		})
		expect(traceWindowReads).toBe(before)
		expect(output.ai?._tag).toBe("decoded")
	})

	// A trace read that ended WITHOUT a cursor read all of it, so a span missing
	// from it is not a paging problem — telling the model to page further would
	// send it after a span the index does not have yet.
	it("says the span is not indexed yet when the whole trace was read without it", async () => {
		const { text, output } = await inspectSpan({ trace_id: AI_SPAN_TRACE_ID, span_id: LAGGED_AI_SPAN_ID })
		expect(text).toContain("not in the AI index yet")
		expect(text).not.toContain("spans of trace")
		expect(output.found).toBe(true)
	})

	// The AI read pins the trace id into a warehouse param, so a trace stored
	// under any other id shape still gets its raw attributes, undecoded.
	it("falls back to the raw view for an AI span under a non-hex trace id", async () => {
		const { output } = await inspectSpan({ trace_id: NON_HEX_TRACE_ID, span_id: NON_HEX_AI_SPAN_ID })
		expect(output.found).toBe(true)
		expect(output.ai).toBeUndefined()
	})

	it("clips the decoded payloads to payload_chars, clamping an out-of-range one", async () => {
		const clipped = markdown(
			await runToolDirect(rt, "inspect_span", {
				trace_id: AI_SPAN_TRACE_ID,
				span_id: AI_SPAN_SPAN_ID,
				payload_chars: 1,
			}),
		)
		expect(clipped).toContain("w… (24 bytes total)")
		// Below the minimum clamps to it, like every limit, rather than failing the call.
		const clamped = markdown(
			await runToolDirect(rt, "inspect_span", {
				trace_id: AI_SPAN_TRACE_ID,
				span_id: AI_SPAN_SPAN_ID,
				payload_chars: 0,
			}),
		)
		expect(clamped).toContain("w… (24 bytes total)")
		const defaulted = markdown(
			await runToolDirect(rt, "inspect_span", { trace_id: AI_SPAN_TRACE_ID, span_id: AI_SPAN_SPAN_ID }),
		)
		expect(defaulted).toContain("why is checkout failing?")
	})

	it("returns its output as structuredContent, decoded view included", async () => {
		const result = await runToolDirect(rt, "inspect_span", {
			trace_id: AI_SPAN_TRACE_ID,
			span_id: AI_SPAN_SPAN_ID,
		})
		const output = Schema.decodeUnknownSync(InspectSpanOutput)(result.structuredContent)
		expect(output.found).toBe(true)
		expect(output.ai?._tag).toBe("decoded")
		expect(output.attributes["gen_ai.request.model"]).toBeDefined()
	})

	it("rejects a timestamp that is not a timestamp as a parameter error", async () => {
		const result = await runToolDirect(rt, "inspect_span", {
			trace_id: SPAN_DETAIL_TRACE_ID,
			span_id: SPAN_DETAIL_SPAN_ID,
			timestamp: "2026-08-47:53",
		})
		expect(result.isError).toBe(true)
		expect(markdown(result)).toContain("`timestamp`")
	})
})

describe("search_logs entries", () => {
	it("prints full ids and the cause-bearing attributes, not the rest", async () => {
		const result = await runToolDirect(rt, "search_logs", {
			start_time: "2026-06-02 09:00:00",
			end_time: "2026-06-02 11:00:00",
		})
		const text = markdown(result)
		expect(text).toContain(`trace=${FIXTURES.traceId} span=${FIXTURES.spanId}`)
		expect(text).toContain('"log.error": "ECONNRESET at pool.acquire"')
		expect(text).not.toContain("http.method")
		expect(text).toContain(`inspect_trace trace_id="${FIXTURES.traceId}" timestamp="2026-06-02 10:00:00"`)
	})
})

describe("search_logs paging", () => {
	// A full page names the call for the next one, with the window and filters repeated so the
	// page after is the same search.
	it("offers the next page as a call that repeats the search", async () => {
		const result = await runToolDirect(rt, "search_logs", {
			start_time: "2026-06-02 09:00:00",
			end_time: "2026-06-02 11:00:00",
			severity: "ERROR",
			limit: 1,
		})
		const text = markdown(result)
		expect(text).toContain("checkout failed: downstream db error")
		expect(text).toContain("Showing 1 of 3 logs.")
		expect(text).toContain(
			'`search_logs start_time="2026-06-02 09:00:00" end_time="2026-06-02 11:00:00" severity="ERROR" limit=1 offset=1`',
		)
		const output = Schema.decodeUnknownSync(SearchLogsOutput)(result.structuredContent)
		expect(output.pagination?.nextOffset).toBe(1)
		expect(output.filters?.severity).toBe("ERROR")
	})

	it("refuses a severity outside the levels", async () => {
		const result = await runToolDirect(rt, "search_logs", { severity: "LOUD" })
		expect(result.isError).toBe(true)
		expect(markdown(result)).toContain("`severity`")
	})
})

// Every one of these reproduces a failure observed in production traces over the
// 8 days to 2026-08-17. They run the REAL handler through the REAL dispatcher, so
// they assert the message an agent actually receives — the thing that decides
// whether it recovers or retries the same mistake.
describe("agent-recoverable error messages", () => {
	// error_detail: 15 failures, 100% of that tool's errors. `list_error_issues`
	// rendered an 8-char slice of a Postgres issue id and `find_errors` claimed the
	// two ids were "the same identity", so agents fed an issue id into a UInt64
	// column and got a raw ClickHouse parse error back.
	it("rejects a truncated issue id with the tool that actually produces fingerprints", async () => {
		const text = markdown(await runToolDirect(rt, "error_detail", { fingerprint: "2b11d788" }))
		expect(text).toContain("find_errors")
		expect(text).toMatch(/decimal/i)
		// The old behaviour: the value reached the SQL and CH complained.
		expect(text).not.toMatch(/toUInt64|syntax error/i)
	})

	it("rejects a full issue UUID rather than querying with it", async () => {
		const text = markdown(
			await runToolDirect(rt, "error_detail", {
				fingerprint: "2b11d788-6f3a-4c21-9f0e-51c4a8d7e930",
			}),
		)
		expect(text).toMatch(/UUID|issue id/i)
		expect(text).not.toMatch(/toUInt64|syntax error/i)
	})

	// The `alert:<uuid>:<scope>` form is an incident id in a third identity space.
	it("routes an alert incident id to the incident tools", async () => {
		const text = markdown(
			await runToolDirect(rt, "error_detail", {
				fingerprint: "alert:c797a165-b518-4d13-9963-c542401431a9:all",
			}),
		)
		expect(text).toContain("incident")
		expect(text).toMatch(/list_alert_incidents|get_incident_timeline/)
	})

	it("accepts a genuine decimal fingerprint", async () => {
		const text = markdown(
			await runToolDirect(rt, "error_detail", { fingerprint: "11640295108927840024" }),
		)
		expect(text).not.toMatch(/Invalid fingerprint/i)
		expect(text).not.toContain("__maple_ui")
	})

	// query_data: 22 failures, 100% of that tool's errors — all a token that is
	// valid for one source/kind combination rejected by another, reported as a bare
	// SchemaError that named neither the combination nor the alternatives.
	it("names the valid group_by values when the token is only valid for the other kind", async () => {
		const text = markdown(
			await runToolDirect(rt, "query_data", {
				source: "metrics",
				kind: "breakdown",
				metric: "avg",
				group_by: "none",
				metric_name: "http.server.duration",
				metric_type: "histogram",
			}),
		)
		expect(text).toContain('"service", "attribute", "resource_attribute"')
		expect(text).toContain('kind="timeseries"')
		expect(text).not.toContain("SchemaError")
	})

	it("narrows a raw-span breakdown to the widest window that fits instead of failing", async () => {
		const result = await runToolDirect(rt, "query_data", {
			source: "traces",
			kind: "breakdown",
			group_by: "span_name",
			start_time: "2026-06-01 00:00:00",
			end_time: "2026-06-02 00:00:00",
		})
		const text = markdown(result)
		expect(result.isError).not.toBe(true)
		expect(text).toContain("start_time: moved to 2026-06-01 22:00:00")
	})

	it("narrows an unfiltered week-long breakdown past the range cap and then the span budget", async () => {
		const result = await runToolDirect(rt, "query_data", {
			source: "traces",
			kind: "breakdown",
			group_by: "span_name",
			start_time: "2026-05-26 00:00:00",
			end_time: "2026-06-02 00:00:00",
		})
		const text = markdown(result)
		expect(result.isError).not.toBe(true)
		expect(text).toContain("start_time: moved to 2026-06-01 00:00:00")
		expect(text).toContain("start_time: moved to 2026-06-01 22:00:00")
	})

	it("names the valid group_by values for the chosen source", async () => {
		const text = markdown(
			await runToolDirect(rt, "query_data", {
				source: "logs",
				kind: "breakdown",
				metric: "count",
				group_by: "http_method",
			}),
		)
		expect(text).toContain('"service", "severity"')
		expect(text).not.toContain("SchemaError")
	})
})
