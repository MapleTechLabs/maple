import type {
	SpanHierarchyRow as SpanHierarchyOutput,
	ListLogsRow as ListLogsOutput,
} from "@maple/query-engine/ch"
import { FIXTURES } from "./utils"
import { Array as Arr, Number as Num, String as Str } from "effect"

const hex = (n: number): string => Str.padStart(16, "0")(n.toString(16))

/** Total spans in the synthetic large trace (> MAX_OVERVIEW_SPANS=100 to force the cap). */
export const LARGE_TRACE_SPAN_COUNT = 150

/**
 * A synthetic large trace: one root server span with many short children and a
 * single error span. Exceeding the 100-span overview budget makes `inspect_trace`
 * render the "Showing N of M spans" note — the Part-1 behavior under test.
 */
export const makeLargeTraceSpans = (count = LARGE_TRACE_SPAN_COUNT): SpanHierarchyOutput[] => {
	const traceId = FIXTURES.traceId
	const rootId = FIXTURES.spanId
	const rows: SpanHierarchyOutput[] = [
		{
			traceId,
			spanId: rootId,
			parentSpanId: "",
			spanName: "GET /api/checkout",
			rawSpanName: "http.server GET",
			serviceName: FIXTURES.service,
			spanKind: "Server",
			durationMs: 850,
			startTime: "2026-06-02 10:00:00",
			statusCode: "Ok",
			statusMessage: "",
			spanAttributes: "{}",
			resourceAttributes: "{}",
			relationship: "related",
		},
	]
	for (let i = 0; i < Num.decrement(count); i = Num.increment(i)) {
		const isError = i === 7
		rows.push({
			traceId,
			spanId: hex(Num.sum(0x1000, i)),
			parentSpanId: rootId,
			spanName: isError ? "db.query users" : `op-${i}`,
			rawSpanName: isError ? "db.query users" : `op-${i}`,
			serviceName: Num.remainder(i, 3) === 0 ? "db" : FIXTURES.service,
			spanKind: "Internal",
			durationMs: isError ? 120 : Num.increment(Num.remainder(i, 10)),
			startTime: "2026-06-02 10:00:00",
			statusCode: isError ? "Error" : "Ok",
			statusMessage: isError ? "connection reset by peer" : "",
			spanAttributes: "{}",
			resourceAttributes: "{}",
			relationship: "related",
		})
	}
	return rows
}

/** A distinct trace id for the "small trace renders in full" regression guard. */
export const SMALL_TRACE_ID = "5b8aa5a2d2c872e8321cf37308d69df2"

/**
 * A small trace (1 root + 4 children, all Ok) — well under MAX_OVERVIEW_SPANS,
 * so `inspect_trace` must render the full tree with NO "Showing N of M" note.
 */
export const makeSmallTraceSpans = (): SpanHierarchyOutput[] => {
	const rootId = "aaaa000000000001"
	const root: SpanHierarchyOutput = {
		traceId: SMALL_TRACE_ID,
		spanId: rootId,
		parentSpanId: "",
		spanName: "GET /api/orders",
		rawSpanName: "http.server GET",
		serviceName: FIXTURES.service,
		spanKind: "Server",
		durationMs: 42,
		startTime: "2026-06-02 10:00:00",
		statusCode: "Ok",
		statusMessage: "",
		spanAttributes: "{}",
		resourceAttributes: "{}",
		relationship: "related",
	}
	const children = Array.from({ length: 4 }, (_, i): SpanHierarchyOutput => ({
		traceId: SMALL_TRACE_ID,
		spanId: `aaaa00000000001${i}`,
		parentSpanId: rootId,
		spanName: `step-${i}`,
		rawSpanName: `step-${i}`,
		serviceName: FIXTURES.service,
		spanKind: "Internal",
		durationMs: Num.increment(i),
		startTime: "2026-06-02 10:00:00",
		statusCode: "Ok",
		statusMessage: "",
		spanAttributes: "{}",
		resourceAttributes: "{}",
		relationship: "related",
	}))
	return [root, ...children]
}

export const DEEP_TRACE_ID = "d33d0000000000000000000000000060"
export const DEEP_TRACE_DEPTH = 60

/** A single chain of spans `DEEP_TRACE_DEPTH` levels deep, ending in an error. */
export const makeDeepTraceSpans = (): SpanHierarchyOutput[] =>
	Array.from({ length: DEEP_TRACE_DEPTH }, (_, i): SpanHierarchyOutput => ({
		traceId: DEEP_TRACE_ID,
		spanId: hex(Num.sum(0xd000, i)),
		parentSpanId: i === 0 ? "" : hex(Num.decrement(Num.sum(0xd000, i))),
		spanName: `level-${i}`,
		rawSpanName: `level-${i}`,
		serviceName: FIXTURES.service,
		spanKind: i === 0 ? "Server" : "Internal",
		durationMs: Num.subtract(DEEP_TRACE_DEPTH, i),
		startTime: "2026-06-02 10:00:00",
		statusCode: i === Num.decrement(DEEP_TRACE_DEPTH) ? "Error" : "Ok",
		statusMessage: "",
		spanAttributes: JSON.stringify({ "app.level": String(i) }),
		resourceAttributes: "{}",
		relationship: "related",
	}))

/** Trace + span ids for the `inspect_span` drill-down regression guards. */
export const SPAN_DETAIL_TRACE_ID = "9c2f1e7a4b6d83f05e1a2c3d4e5f6071"
export const SPAN_DETAIL_SPAN_ID = "c1c1c1c1c1c1c1c1"
export const MISSING_SPAN_ID = "deadbeefdeadbeef"

/** The rest of `spanDetailQuery`'s columns, for a span with no events, links or scope. */
export const BARE_SPAN_DETAIL = {
	traceState: "",
	sampleRate: 1,
	resourceSchemaUrl: "",
	scopeSchemaUrl: "",
	scopeName: "",
	scopeVersion: "",
	scopeAttributes: "{}",
	flags: 1,
	droppedAttributesCount: 0,
	droppedEventsCount: 0,
	droppedLinksCount: 0,
	spanStart: "2026-06-02 10:00:00.000000000",
	eventsTimestamp: "[]",
	eventsName: "[]",
	eventsAttributes: "[]",
	linksTraceId: "[]",
	linksSpanId: "[]",
	linksTraceState: "[]",
	linksAttributes: "[]",
}

/** One full-attribute row for `inspect_span` (shape: spanDetailQuery output). */
export const makeSpanDetailRows = (): ReadonlyArray<Record<string, unknown>> => [
	{
		traceId: SPAN_DETAIL_TRACE_ID,
		spanId: SPAN_DETAIL_SPAN_ID,
		// Every column `spanDetailQuery` selects — the row is validated against
		// the compiled query's schema now, so a partial one is a decode failure.
		parentSpanId: "",
		spanName: "POST /api/checkout",
		rawSpanName: "POST",
		serviceName: FIXTURES.service,
		spanKind: "Server",
		durationMs: 120,
		startTime: "2026-06-02 10:00:00",
		statusCode: "Ok",
		statusMessage: "",
		spanAttributes: JSON.stringify({ "http.method": "POST", "http.route": "/api/checkout" }),
		resourceAttributes: JSON.stringify({ "service.name": FIXTURES.service }),
		...BARE_SPAN_DETAIL,
	},
]

/** A trace with no stored root: two orphan subtrees, one span with events, all sampled 1 in 4. */
export const SIGNAL_TRACE_ID = "51a9a1000000000000000000000000aa"
export const SIGNAL_SPAN_ID = "51a9a10000000002"
export const SIGNAL_MISSING_ROOT_ID = "51a9a100000000ff"
const SIGNAL_SPAN_IDS = ["51a9a10000000001", SIGNAL_SPAN_ID, "51a9a10000000003"]

/** `spanHierarchyQuery` rows: two children of a root that was never stored, and a grandchild. */
export const makeSignalTraceSpans = (): SpanHierarchyOutput[] =>
	Arr.map(SIGNAL_SPAN_IDS, (spanId, index): SpanHierarchyOutput => ({
		traceId: SIGNAL_TRACE_ID,
		spanId,
		parentSpanId: index === 2 ? SIGNAL_SPAN_ID : SIGNAL_MISSING_ROOT_ID,
		spanName: ["charge card", "process batch", "store receipt"][index] ?? "span",
		rawSpanName: ["charge card", "process batch", "store receipt"][index] ?? "span",
		serviceName: index === 0 ? "billing" : "worker",
		spanKind: index === 1 ? "Consumer" : "Internal",
		durationMs: Num.multiply(20, Num.increment(index)),
		startTime: "2026-06-02 10:00:00",
		statusCode: "Ok",
		statusMessage: "",
		spanAttributes: "{}",
		resourceAttributes: "{}",
		relationship: "related",
	}))

/** `traceSpanSignalsQuery` rows for that trace: every span sampled, one with three events. */
export const makeSignalRows = (): ReadonlyArray<Record<string, unknown>> =>
	Arr.map(SIGNAL_SPAN_IDS, (spanId) => ({
		spanId,
		spanStart: "2026-06-02 10:00:00.000000000",
		sampleRate: 4,
		eventCount: spanId === SIGNAL_SPAN_ID ? 3 : 0,
		eventNames: spanId === SIGNAL_SPAN_ID ? '["batch.received","retry","exception"]' : "[]",
		exceptionCount: spanId === SIGNAL_SPAN_ID ? 1 : 0,
		exceptionType: spanId === SIGNAL_SPAN_ID ? "TimeoutError" : "",
		exceptionMessage: spanId === SIGNAL_SPAN_ID ? "queue visibility timeout" : "",
	}))

/** `spanDetailQuery` row for the span with events: links, a scope, a weight and a pod resource. */
export const makeSignalSpanDetailRows = (): ReadonlyArray<Record<string, unknown>> => [
	{
		traceId: SIGNAL_TRACE_ID,
		spanId: SIGNAL_SPAN_ID,
		parentSpanId: SIGNAL_MISSING_ROOT_ID,
		spanName: "process batch",
		rawSpanName: "process batch",
		serviceName: "worker",
		spanKind: "Consumer",
		durationMs: 40,
		startTime: "2026-06-02 10:00:00",
		statusCode: "Ok",
		statusMessage: "",
		spanAttributes: JSON.stringify({ "messaging.system": "sqs" }),
		resourceAttributes: JSON.stringify({
			"service.name": "worker",
			"k8s.pod.name": "worker-7c9f-x2x",
			"k8s.namespace.name": "jobs",
			"k8s.node.name": "node-a",
			"host.name": "worker-7c9f-x2x",
		}),
		...BARE_SPAN_DETAIL,
		sampleRate: 4,
		scopeName: "@acme/queue",
		scopeVersion: "1.2.0",
		eventsTimestamp: JSON.stringify([
			"2026-06-02 10:00:00.005000000",
			"2026-06-02 10:00:00.012000000",
			"2026-06-02 10:00:00.030000000",
		]),
		eventsName: JSON.stringify(["batch.received", "retry", "exception"]),
		eventsAttributes: JSON.stringify([
			{ "batch.size": "2" },
			{ attempt: "1" },
			{ "exception.type": "TimeoutError", "exception.message": "queue visibility timeout" },
		]),
		linksTraceId: JSON.stringify([SPAN_DETAIL_TRACE_ID]),
		linksSpanId: JSON.stringify([SPAN_DETAIL_SPAN_ID]),
		linksTraceState: JSON.stringify([""]),
		linksAttributes: JSON.stringify([{ "messaging.message.id": "m-1" }]),
	},
]

/* -------------------------------------------------------------------------- */
/* An AI agent span, as `inspect_span` reaches it: the point lookup that finds  */
/* it, and the trace read that decodes it                                      */
/* -------------------------------------------------------------------------- */

export const AI_SPAN_TRACE_ID = "4d2c1b0a9f8e7d6c5b4a3928170615ff"
/** The LLM call: it requests a tool, whose result is on the span below. */
export const AI_SPAN_SPAN_ID = "a1a1a1a1a1a1a1a1"
export const AI_TOOL_SPAN_ID = "a2a2a2a2a2a2a2a2"
/** A trace too large for one read, and an AI span past its first page. */
export const PARTIAL_AI_TRACE_ID = "5e3d2c1b0a9f8e7d6c5b4a3928170611"
export const PARTIAL_AI_SPAN_ID = "b9b9b9b9b9b9b9b9"
export const PARTIAL_AI_TRACE_SPANS = 2_001
/** The same trace's FIRST span: decoded, but with the rest of the trace — and
 *  so the tool span answering its call — past what the read carried. */
export const PARTIAL_AI_FIRST_SPAN_ID = "c000000000000000"

const AI_SPAN_ATTRIBUTES = {
	"maple_ai.session.id": "wrun_01KZEVAL",
	"maple_ai.vendor.id": "eve",
	"gen_ai.operation.name": "chat",
	"gen_ai.request.model": "gpt-5",
	"gen_ai.response.model": "gpt-5",
	"gen_ai.usage.input_tokens": "1200",
	"maple_ai.llm_call": "1",
	"maple_ai.usage.input_tokens": "1200",
	"gen_ai.input.messages": JSON.stringify([
		{ role: "user", parts: [{ type: "text", content: "why is checkout failing?" }] },
	]),
	"gen_ai.output.messages": JSON.stringify([
		{
			role: "assistant",
			parts: [{ type: "tool_call", id: "call_1", name: "run_sql", arguments: { sql: "select 1" } }],
		},
	]),
}

/** The point lookup, in `spanDetailQuery`'s output shape. */
export const makeAiSpanDetailRows = (
	spanId: string = AI_SPAN_SPAN_ID,
	traceId: string = AI_SPAN_TRACE_ID,
): ReadonlyArray<Record<string, unknown>> => [
	{
		traceId,
		spanId,
		parentSpanId: "",
		spanName: "chat gpt-5",
		rawSpanName: "chat gpt-5",
		serviceName: FIXTURES.service,
		spanKind: "Client",
		durationMs: 1_200,
		startTime: "2026-06-02 10:00:00",
		statusCode: "Unset",
		statusMessage: "",
		spanAttributes: JSON.stringify(AI_SPAN_ATTRIBUTES),
		resourceAttributes: JSON.stringify({ "service.name": FIXTURES.service }),
		...BARE_SPAN_DETAIL,
	},
]

/** One agent span in the wire shape `aiSessionSpansRowSchema` decodes — the row
 *  every AI read (a session's spans, a trace's spans) answers with. */
export const aiSpanRow = (row: {
	readonly spanId: string
	readonly spanName: string
	readonly attributes: Record<string, string>
	readonly traceId?: string
	readonly parentSpanId?: string
	readonly timestamp?: string
	readonly durationMs?: number
	readonly statusCode?: string
}): Record<string, unknown> => ({
	traceId: row.traceId ?? AI_SPAN_TRACE_ID,
	spanId: row.spanId,
	parentSpanId: row.parentSpanId ?? "",
	spanName: row.spanName,
	spanKind: "Client",
	serviceName: FIXTURES.service,
	durationMs: row.durationMs ?? 1_200,
	statusCode: row.statusCode ?? "Unset",
	statusMessage: row.statusCode === "Error" ? "tool call failed" : "",
	timestamp: row.timestamp ?? "2026-06-02 10:00:00.000000000",
	spanAttributes: row.attributes,
})

/** The trace behind the AI span, in `aiSessionSpansRowSchema`'s shape: the call
 *  and the tool span that answered it. */
export const makeAiTraceSpanRows = (): ReadonlyArray<Record<string, unknown>> => [
	aiSpanRow({ spanId: AI_SPAN_SPAN_ID, spanName: "chat gpt-5", attributes: AI_SPAN_ATTRIBUTES }),
	aiSpanRow({
		spanId: AI_TOOL_SPAN_ID,
		spanName: "execute_tool run_sql",
		attributes: {
			"maple_ai.session.id": "wrun_01KZEVAL",
			"maple_ai.vendor.id": "eve",
			"gen_ai.operation.name": "execute_tool",
			"gen_ai.tool.name": "run_sql",
			"gen_ai.tool.call.id": "call_1",
			"gen_ai.tool.call.result": JSON.stringify({ error: "table orders does not exist" }),
			"maple_ai.llm_call": "0",
			"maple_ai.tool_call": "1",
		},
	}),
]

/** One row past the trace-pinned read's limit, and the inspected span in none
 *  of them: the read returns a cursor, so absence is not absence. */
export const makePartialAiTraceSpanRows = (): ReadonlyArray<Record<string, unknown>> =>
	Array.from({ length: PARTIAL_AI_TRACE_SPANS }, (_, index) =>
		aiSpanRow({
			spanId: `c${Str.padStart(15, "0")(index.toString(16))}`,
			spanName: "chat gpt-5",
			// The first span is the LLM call that requested `call_1`; the tool span
			// that answered it is not in this trace's first page.
			attributes:
				index === 0
					? AI_SPAN_ATTRIBUTES
					: {
							"maple_ai.vendor.id": "eve",
							"gen_ai.operation.name": "chat",
							"maple_ai.llm_call": "1",
						},
			traceId: PARTIAL_AI_TRACE_ID,
		}),
	)

/** A trace's own bounds, as `aiTraceWindowQuery` reports them: what
 *  `inspect_span` resolves before it reads the trace as agent spans. */
export const makeAiTraceWindowRows = (): ReadonlyArray<Record<string, unknown>> => [
	{
		startTime: "2026-06-01 10:00:00.000000000",
		endTime: "2026-06-03 10:00:00.000000000",
		spanCount: PARTIAL_AI_TRACE_SPANS,
	},
]

export const makeTraceLogs = (): ListLogsOutput[] => [
	{
		timestamp: "2026-06-02 10:00:00",
		exactTimestamp: "2026-06-02 10:00:00",
		severityText: "ERROR",
		severityNumber: 17,
		serviceName: FIXTURES.service,
		body: "checkout failed: downstream db error",
		traceId: FIXTURES.traceId,
		spanId: FIXTURES.spanId,
		// The list-logs cursor identity — a real selected column, so a row without
		// it no longer decodes.
		scopeName: "",
		scopeVersion: "",
		recordIdentity: "0123456789ABCDEF0123456789ABCDEF",
		logAttributes: JSON.stringify({ "log.error": "ECONNRESET at pool.acquire", "http.method": "POST" }),
		resourceAttributes: "{}",
	},
]
