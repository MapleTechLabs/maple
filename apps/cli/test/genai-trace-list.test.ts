// The GenAI reads of lane S14 on a real ClickHouse engine, over rows shaped like real telemetry:
// model, tokens and cost of a page of traces from `ai_trace_index`; provider and operation as
// index columns, facets and a filter; and a call's prompt and reply read from span events and
// correlated log records when its span attributes hold none.

import { afterAll, beforeAll, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as CH from "@maple/query-engine/ch"
import * as Integrations from "@maple/query-engine-integrations"
import { CH as Compile } from "@maple/query-engine"
import { normalizeSqlForClickHouseClient } from "@maple/query-engine/execution"
import { OrgId } from "@maple/domain"
import { Array as Arr, DateTime, Number as Num, Option, Record as Rec, Schema, String as Str } from "effect"
import schemaSql from "@maple/local-server/schema/local-schema.sql" with { type: "text" }
import { Chdb } from "@maple/local-server/chdb"
import { decodeJsonEachRow } from "@maple/local-server/chdb-rows"
import { describeWithChdb } from "./libchdb-test-support"

const ORG = "org_genai_trace_list"
/** Recent, so every TTL keeps the seeds. */
const AT_MS = Num.subtract(
	Num.multiply(Math.floor(Num.divideUnsafe(DateTime.nowUnsafe().epochMilliseconds, 1000)), 1000),
	3_600_000,
)

const AGENT_TRACE = "a0000000000000000000000000000001"
const PLAIN_TRACE = "a0000000000000000000000000000002"
const VERTEX_TRACE = "a0000000000000000000000000000003"
const EVENT_TRACE = "a0000000000000000000000000000004"

const ts = (ms: number) =>
	Str.slice(0, 23)(Str.replace("T", " ")(DateTime.formatIso(DateTime.makeUnsafe(ms))))

const quoted = (value: string) => `'${Str.replaceAll("'", "\\'")(Str.replaceAll("\\", "\\\\")(value))}'`

const map = (entries: Readonly<Record<string, string>>) =>
	`map(${Arr.join(
		Arr.map(Rec.toEntries(entries), ([key, value]) => `${quoted(key)}, ${quoted(value)}`),
		", ",
	)})`

const list = <A>(items: ReadonlyArray<A>, render: (item: A) => string) =>
	`[${Arr.join(Arr.map(items, render), ", ")}]`

type Event = readonly [name: string, attributes: Readonly<Record<string, string>>]

interface Span {
	readonly traceId: string
	readonly spanId: string
	readonly parentSpanId?: string
	readonly name: string
	readonly atMs?: number
	readonly attributes?: Readonly<Record<string, string>>
	readonly events?: ReadonlyArray<Event>
}

const insertSpan = (db: Chdb, span: Span) => {
	const at = ts(span.atMs ?? AT_MS)
	const events = span.events ?? []
	db.exec(
		`INSERT INTO traces (OrgId, Timestamp, TraceId, SpanId, ParentSpanId, ServiceName, SpanName, Duration, SpanAttributes, EventsTimestamp, EventsName, EventsAttributes) VALUES ('${ORG}', '${at}', '${span.traceId}', '${span.spanId}', '${span.parentSpanId ?? ""}', 'support-agent', ${quoted(span.name)}, 2000000000, ${map(span.attributes ?? {})}, ${list(events, () => `'${at}'`)}, ${list(events, ([name]) => quoted(name))}, ${list(events, ([, attributes]) => map(attributes))})`,
	)
}

const insertLog = (
	db: Chdb,
	log: {
		readonly traceId: string
		readonly spanId: string
		readonly atMs: number
		readonly body: string
		readonly attributes: Readonly<Record<string, string>>
	},
) =>
	db.exec(
		`INSERT INTO logs (OrgId, Timestamp, TimestampTime, TraceId, SpanId, ServiceName, Body, LogAttributes, ResourceAttributes) VALUES ('${ORG}', '${ts(log.atMs)}', '${Str.slice(0, 19)(ts(log.atMs))}', '${log.traceId}', '${log.spanId}', 'support-agent', ${quoted(log.body)}, ${map(log.attributes)}, map())`,
	)

/** A model call as the gateway stamps it: its verdict, model and disjoint usage buckets. */
const modelCall = (
	model: string,
	usage: {
		readonly input: number
		readonly output: number
		readonly cacheRead?: number
		readonly cost?: number
	},
	extra: Readonly<Record<string, string>> = {},
): Readonly<Record<string, string>> => ({
	"maple_ai.vendor.id": "otel_genai",
	"maple_ai.llm_call": "1",
	"maple_ai.model": model,
	"maple_ai.usage.input_tokens": String(usage.input),
	"maple_ai.usage.output_tokens": String(usage.output),
	...Option.match(Option.fromUndefinedOr(usage.cacheRead), {
		onNone: () => undefined,
		onSome: (cacheRead) => ({ "maple_ai.usage.cache_read_tokens": String(cacheRead) }),
	}),
	...Option.match(Option.fromUndefinedOr(usage.cost), {
		onNone: () => undefined,
		onSome: (cost) => ({ "maple_ai.usage.cost": String(cost) }),
	}),
	"gen_ai.operation.name": "chat",
	"gen_ai.request.model": model,
	...extra,
})

const params = {
	orgId: OrgId.make(ORG),
	startTime: Str.slice(0, 19)(ts(Num.subtract(AT_MS, 3_600_000))),
	endTime: Str.slice(0, 19)(ts(Num.sum(AT_MS, 3_600_000))),
}

describeWithChdb("GenAI trace list, provider and operation, and content events", () => {
	let root = ""
	let db: Chdb
	const run = <A>(compiled: { readonly sql: string }, schema: Schema.Codec<A, unknown>) =>
		decodeJsonEachRow(schema)(db.query(normalizeSqlForClickHouseClient(compiled.sql)))

	beforeAll(() => {
		root = mkdtempSync(join(tmpdir(), "maple-genai-trace-list-"))
		db = Chdb.open({ dataDir: join(root, "data"), schemaSql })

		// An agent trace: two model calls on two models under one agent span, and a tool call.
		insertSpan(db, {
			traceId: AGENT_TRACE,
			spanId: "1000000000000001",
			name: "invoke_agent support",
			attributes: { "maple_ai.vendor.id": "otel_genai", "gen_ai.operation.name": "invoke_agent" },
		})
		insertSpan(db, {
			traceId: AGENT_TRACE,
			spanId: "1000000000000002",
			parentSpanId: "1000000000000001",
			name: "chat claude-sonnet-4-5",
			atMs: Num.sum(AT_MS, 100),
			attributes: modelCall(
				"claude-sonnet-4-5",
				{ input: 1200, output: 300, cacheRead: 5000, cost: 0.0123 },
				{ "gen_ai.provider.name": "anthropic" },
			),
		})
		insertSpan(db, {
			traceId: AGENT_TRACE,
			spanId: "1000000000000003",
			parentSpanId: "1000000000000001",
			name: "chat claude-haiku-4-5",
			atMs: Num.sum(AT_MS, 2500),
			attributes: modelCall(
				"claude-haiku-4-5",
				{ input: 800, output: 100, cost: 0.001 },
				{ "gen_ai.provider.name": "anthropic" },
			),
		})
		insertSpan(db, {
			traceId: AGENT_TRACE,
			spanId: "1000000000000004",
			parentSpanId: "1000000000000001",
			name: "execute_tool search",
			atMs: Num.sum(AT_MS, 2200),
			attributes: {
				"maple_ai.vendor.id": "otel_genai",
				"maple_ai.tool_call": "1",
				"maple_ai.tool.name": "search",
				"gen_ai.operation.name": "execute_tool",
			},
		})
		// An ordinary trace: no GenAI span, so the index holds nothing for it.
		insertSpan(db, { traceId: PLAIN_TRACE, spanId: "2000000000000001", name: "GET /checkout" })
		// A model call that names its provider the old way and reports no cost.
		insertSpan(db, {
			traceId: VERTEX_TRACE,
			spanId: "3000000000000001",
			name: "generate_content gemini-2.5-pro",
			attributes: {
				...modelCall("gemini-2.5-pro", { input: 50, output: 20 }),
				"gen_ai.system": "vertex_ai",
				"gen_ai.operation.name": "generate_content",
			},
		})

		// Content as events. One call holds the convention's details event as a span event.
		insertSpan(db, {
			traceId: EVENT_TRACE,
			spanId: "4000000000000001",
			name: "chat gpt-4.1-mini",
			attributes: modelCall("gpt-4.1-mini", { input: 10, output: 5 }),
			events: [
				["exception", { "exception.message": "retry" }],
				[
					Integrations.AI_INFERENCE_DETAILS_EVENT,
					{
						"gen_ai.input.messages":
							'[{"role":"user","parts":[{"type":"text","content":"Where is my order?"}]}]',
						"gen_ai.output.messages":
							'[{"role":"assistant","parts":[{"type":"text","content":"It ships today."}],"finish_reason":"stop"}]',
						"gen_ai.system_instructions": '[{"type":"text","content":"Be brief."}]',
					},
				],
			],
		})
		// Another has no span event: its messages are log records correlated to the span.
		insertSpan(db, {
			traceId: EVENT_TRACE,
			spanId: "4000000000000002",
			name: "chat gpt-4.1-mini",
			atMs: Num.sum(AT_MS, 3000),
			attributes: modelCall("gpt-4.1-mini", { input: 12, output: 6 }),
		})
		insertLog(db, {
			traceId: EVENT_TRACE,
			spanId: "4000000000000002",
			atMs: Num.sum(AT_MS, 3001),
			body: '{"content":"Cancel it instead."}',
			attributes: { "event.name": "gen_ai.user.message", "gen_ai.system": "openai" },
		})
		insertLog(db, {
			traceId: EVENT_TRACE,
			spanId: "4000000000000002",
			atMs: Num.sum(AT_MS, 4800),
			body: '{"index":0,"finish_reason":"stop","message":{"role":"assistant","content":"Cancelled."}}',
			attributes: { "event.name": "gen_ai.choice", "gen_ai.system": "openai" },
		})
		// Not content: an ordinary log line of the same span, and a message of a span outside the read.
		insertLog(db, {
			traceId: EVENT_TRACE,
			spanId: "4000000000000002",
			atMs: Num.sum(AT_MS, 3500),
			body: "calling the model",
			attributes: {},
		})
		insertLog(db, {
			traceId: EVENT_TRACE,
			spanId: "4999999999999999",
			atMs: Num.sum(AT_MS, 3600),
			body: '{"content":"Someone else."}',
			attributes: { "event.name": "gen_ai.user.message" },
		})
		// The same span's message a day later: outside the spans' window.
		insertLog(db, {
			traceId: EVENT_TRACE,
			spanId: "4000000000000002",
			atMs: Num.sum(AT_MS, 86_400_000),
			body: '{"content":"Too late."}',
			attributes: { "event.name": "gen_ai.user.message" },
		})
	})

	afterAll(() => {
		db.close()
		rmSync(root, { recursive: true, force: true })
	})

	const Measure = Schema.Struct({
		traceId: Schema.String,
		models: Schema.Array(Schema.String),
		llmCalls: CH.CHNumber,
		inputTokens: CH.CHNumber,
		outputTokens: CH.CHNumber,
		totalTokens: CH.CHNumber,
		cost: CH.CHNumber,
	})

	test("a page's traces get their models, tokens and cost; a trace with no GenAI span gets no row", () => {
		const rows = run(
			Compile.compileUnsafe(
				CH.traceGenAiMeasuresQuery({ traceIds: [AGENT_TRACE, PLAIN_TRACE, VERTEX_TRACE] }),
				params,
			),
			Measure,
		)
		const measures = CH.toTraceGenAiMeasures(rows)
		expect(Arr.sort(Rec.keys(measures), Str.Order)).toEqual([AGENT_TRACE, VERTEX_TRACE])
		const agent = measures[AGENT_TRACE]
		expect(Arr.sort(agent?.models ?? [], Str.Order)).toEqual(["claude-haiku-4-5", "claude-sonnet-4-5"])
		expect(agent?.llmCalls).toBe(2)
		expect(agent?.inputTokens).toBe(2000)
		expect(agent?.outputTokens).toBe(400)
		// Every bucket: the cache read is in the total and in neither half.
		expect(agent?.totalTokens).toBe(7400)
		expect(agent?.cost).toBeCloseTo(0.0133, 6)
		// No cost reported is 0, never a price Maple made up.
		expect(measures[VERTEX_TRACE]).toEqual({
			models: ["gemini-2.5-pro"],
			llmCalls: 1,
			inputTokens: 50,
			outputTokens: 20,
			totalTokens: 70,
			cost: 0,
		})

		// the read is bounded by its window: a trace outside it is not looked up
		const before = {
			...params,
			startTime: Str.slice(0, 19)(ts(Num.subtract(AT_MS, 86_400_000))),
			endTime: Str.slice(0, 19)(ts(Num.subtract(AT_MS, 82_800_000))),
		}
		expect(
			run(
				Compile.compileUnsafe(CH.traceGenAiMeasuresQuery({ traceIds: [AGENT_TRACE] }), before),
				Measure,
			),
		).toEqual([])

		// the index carries provider and operation, an old `gen_ai.system` value under its new name
		const Indexed = Schema.Struct({
			TraceId: Schema.String,
			Provider: Schema.String,
			Operation: Schema.String,
		})
		const indexed = decodeJsonEachRow(Indexed)(
			db.query(
				`SELECT TraceId, Provider, Operation FROM ai_trace_index WHERE OrgId = '${ORG}' AND IsLlmCall = 1 AND TraceId IN ('${AGENT_TRACE}', '${VERTEX_TRACE}') ORDER BY TraceId, Timestamp`,
			),
		)
		expect(indexed).toEqual([
			{ TraceId: AGENT_TRACE, Provider: "anthropic", Operation: "chat" },
			{ TraceId: AGENT_TRACE, Provider: "anthropic", Operation: "chat" },
			{ TraceId: VERTEX_TRACE, Provider: "gcp.vertex_ai", Operation: "generate_content" },
		])
	})

	const Facet = Schema.Struct({ name: Schema.String, count: CH.CHNumber, facetType: Schema.String })
	const facetsOf = (opts: Integrations.AiSessionFacetsOpts, type: string) =>
		Arr.sort(
			Arr.map(
				Arr.filter(
					run(Compile.compileUnsafe(Integrations.aiSessionFacetsQuery(opts), params), Facet),
					(row) => row.facetType === type,
				),
				(row) => `${row.name}=${row.count}`,
			),
			Str.Order,
		)

	test("provider and operation are facets beside the model, counted in sessions", () => {
		expect(facetsOf({}, "provider")).toEqual(["anthropic=1", "gcp.vertex_ai=1"])
		expect(facetsOf({}, "operation")).toEqual([
			"chat=2",
			"execute_tool=1",
			"generate_content=1",
			"invoke_agent=1",
		])
		// The read a store below migration 0086 falls back to names neither column.
		expect(facetsOf({ providerOperation: false }, "provider")).toEqual([])
		expect(facetsOf({ providerOperation: false }, "operation")).toEqual([])
		expect(facetsOf({ providerOperation: false }, "model")).toEqual(facetsOf({}, "model"))

		// a provider or operation filter keeps the sessions that carry it
		const Session = Schema.Struct({ sessionId: Schema.String })
		const sessions = (opts: Integrations.AiSessionPageOpts) =>
			Arr.sort(
				Arr.map(
					run(Compile.compileUnsafe(Integrations.aiSessionPageQuery(opts), params), Session),
					(row) => row.sessionId,
				),
				Str.Order,
			)
		expect(sessions({ providers: ["gcp.vertex_ai"] })).toEqual([`trace:${VERTEX_TRACE}`])
		expect(sessions({ operations: ["execute_tool"] })).toEqual([`trace:${AGENT_TRACE}`])
		expect(sessions({ providers: ["anthropic"], operations: ["generate_content"] })).toEqual([])
	})

	const spanRow = (spanId: string, atMs: number): Integrations.AiSessionSpansOutput => ({
		traceId: EVENT_TRACE,
		spanId,
		parentSpanId: "",
		spanName: "chat gpt-4.1-mini",
		spanKind: "Client",
		serviceName: "support-agent",
		durationMs: 2000,
		statusCode: "Ok",
		statusMessage: "",
		timestamp: ts(atMs),
		spanAttributes: modelCall("gpt-4.1-mini", { input: 10, output: 5 }),
	})
	const lacking = [spanRow("4000000000000001", AT_MS), spanRow("4000000000000002", Num.sum(AT_MS, 3000))]
	const ids = {
		spans: Arr.map(lacking, (row) => ({ traceId: EVENT_TRACE, spanId: row.spanId })),
	}
	const windows = Integrations.contentEventWindows(lacking)

	test("a call's span events give its prompt, reply and system instructions", () => {
		{
			const bounds = Option.getOrThrow(windows).spans
			const rows = run(
				Compile.compileUnsafe(Integrations.aiSpanContentEventsQuery(ids), {
					orgId: params.orgId,
					...bounds,
				}),
				Integrations.aiSpanContentEventsRowSchema,
			)
			// Only the span holding a `gen_ai.*` event answers, and only with those events.
			expect(Arr.map(rows, (row) => [row.spanId, row.eventsName])).toEqual([
				["4000000000000001", [Integrations.AI_INFERENCE_DETAILS_EVENT]],
			])
			const first = Arr.getUnsafe(rows, 0)
			const span = Integrations.mapAiSpan(
				Integrations.withContentEvents(
					Arr.getUnsafe(lacking, 0),
					Integrations.spanContentEvents(first),
				),
			)
			expect(span.genAi.inputMessages).toEqual([
				{ role: "user", parts: [{ type: "text", content: "Where is my order?" }] },
			])
			expect(span.genAi.outputMessages).toEqual([
				{
					role: "assistant",
					parts: [{ type: "text", content: "It ships today." }],
					finish_reason: "stop",
				},
			])
			expect(span.genAi.systemInstructions).toEqual([{ type: "text", content: "Be brief." }])
		}
		{
			// a span that shares its trace id with one listed span and its span id with another is not read
			// Listed: the event trace's second span, and the first span's id under another trace. The
			// event trace's first span holds events and matches both id lists, but is neither pair.
			const crossed = {
				spans: [
					{ traceId: EVENT_TRACE, spanId: "4000000000000002" },
					{ traceId: PLAIN_TRACE, spanId: "4000000000000001" },
				],
			}
			const rows = run(
				Compile.compileUnsafe(Integrations.aiSpanContentEventsQuery(crossed), {
					orgId: params.orgId,
					...Option.getOrThrow(windows).spans,
				}),
				Integrations.aiSpanContentEventsRowSchema,
			)
			expect(rows).toEqual([])
		}
		{
			// correlated log records give the rest, bounded by the spans' ids and window
			const bounds = Option.getOrThrow(windows).logs
			const rows = run(
				Compile.compileUnsafe(Integrations.aiLogContentEventsQuery(ids), {
					orgId: params.orgId,
					...bounds,
				}),
				Integrations.aiLogContentEventsRowSchema,
			)
			// Not the plain log line, the other span's message, or the one a day later.
			expect(Arr.map(rows, (row) => [row.spanId, row.name])).toEqual([
				["4000000000000002", "gen_ai.user.message"],
				["4000000000000002", "gen_ai.choice"],
			])
			const span = Integrations.mapAiSpan(
				Integrations.withContentEvents(
					Arr.getUnsafe(lacking, 1),
					Arr.map(rows, Integrations.logContentEvent),
				),
			)
			expect(span.genAi.inputMessages).toEqual([{ role: "user", content: "Cancel it instead." }])
			expect(span.genAi.outputMessages).toEqual([
				{ role: "assistant", content: "Cancelled.", finish_reason: "stop" },
			])
			expect(span.genAi.responseFinishReasons).toEqual(["stop"])
		}
	})

	test("aiTraceSpansQuery bounds oversized attributes while preserving user prompt, completion envelope, and tool calls", () => {
		const OVERSIZED_TRACE = "a0000000000000000000000000000005"
		const history = [
			{ role: "system", content: "You are helpful." },
			{ role: "user", content: "Old turn prompt" },
			...Arr.makeBy(12, (i) => ({
				role: "assistant",
				content: `Filler ${i}: ${Str.repeat(6_000)("x")}`,
			})),
			{ role: "user", content: "Summarize the Q4 report" },
			{ role: "assistant", content: "Step 1" },
			{ role: "tool", tool_call_id: "c1", content: "R1" },
			{ role: "assistant", content: "Step 2" },
			{ role: "tool", tool_call_id: "c2", content: "R2" },
			{ role: "assistant", content: "Step 3" },
			{ role: "tool", tool_call_id: "c3", content: "R3" },
		]
		const completionEnvelope = JSON.stringify({
			completion: `Final answer: ${Str.repeat(45_000)("a")}`,
			reasoning: `Thinking: ${Str.repeat(45_000)("r")}`,
		})
		const openAiToolOutput = JSON.stringify([
			{
				role: "assistant",
				content: `Calling tool ${Str.repeat(60_000)("c")}`,
				tool_calls: [
					{
						id: "call_42",
						type: "function",
						function: { name: "run_sql", arguments: `{"sql":"${Str.repeat(12_000)("z")}"}` },
					},
				],
			},
		])
		const partsToolOutput = JSON.stringify([
			{
				role: "assistant",
				parts: [
					{ type: "text", content: Str.repeat(60_000)("t") },
					{
						type: "tool_call",
						id: "call_99",
						name: "inspect_span",
						arguments: { big: Str.repeat(12_000)("w") },
					},
				],
			},
		])
		const boundaryHistory = JSON.stringify(
			Arr.makeBy(9, (i) => ({ role: "user", content: `${i}:${Str.repeat(7_470)("b")}` })),
		)
		const controlEscapeOutput = JSON.stringify([{ role: "user", content: Str.repeat(70_000)("\u0000") }])
		const contentArrayHistory = JSON.stringify([
			{
				role: "user",
				content: [
					...Arr.makeBy(4, (i) => ({ type: "image", data: `img-${i}-${Str.repeat(18_000)("i")}` })),
					{ type: "text", text: "Describe these screenshots" },
				],
			},
		])
		const chatCompletionOutput = JSON.stringify({
			choices: [
				{
					finish_reason: "length",
					message: { role: "assistant", content: `Choice reply: ${Str.repeat(70_000)("m")}` },
				},
			],
		})
		const bareMessageOutput = JSON.stringify({
			role: "assistant",
			parts: [
				{ type: "text", content: Str.repeat(68_000)("n") },
				{ type: "tool_call_response", id: "call_obj", result: { ok: true, count: 42 } },
			],
		})

		insertSpan(db, {
			traceId: OVERSIZED_TRACE,
			spanId: "5000000000000001",
			name: "chat oversized-history",
			attributes: modelCall(
				"gpt-4o",
				{ input: 100, output: 50 },
				{
					"gen_ai.input.messages": JSON.stringify(history),
					"gen_ai.completion": completionEnvelope,
				},
			),
		})
		insertSpan(db, {
			traceId: OVERSIZED_TRACE,
			spanId: "5000000000000002",
			name: "chat openai-tool-calls",
			attributes: modelCall(
				"gpt-4o",
				{ input: 10, output: 20 },
				{
					"gen_ai.output.messages": openAiToolOutput,
				},
			),
		})
		insertSpan(db, {
			traceId: OVERSIZED_TRACE,
			spanId: "5000000000000003",
			name: "chat parts-tool-calls",
			attributes: modelCall(
				"gpt-4o",
				{ input: 10, output: 20 },
				{
					"gen_ai.output.messages": partsToolOutput,
				},
			),
		})
		insertSpan(db, {
			traceId: OVERSIZED_TRACE,
			spanId: "5000000000000004",
			name: "chat boundary-cap",
			attributes: modelCall(
				"gpt-4o",
				{ input: 10, output: 20 },
				{
					"gen_ai.input.messages": boundaryHistory,
					"gen_ai.output.messages": controlEscapeOutput,
				},
			),
		})
		insertSpan(db, {
			traceId: OVERSIZED_TRACE,
			spanId: "5000000000000005",
			name: "chat content-array-and-choices",
			attributes: modelCall(
				"gpt-4o",
				{ input: 10, output: 20 },
				{
					"gen_ai.input.messages": contentArrayHistory,
					"gen_ai.output.messages": chatCompletionOutput,
				},
			),
		})
		insertSpan(db, {
			traceId: OVERSIZED_TRACE,
			spanId: "5000000000000006",
			name: "chat bare-message",
			attributes: modelCall(
				"gpt-4o",
				{ input: 10, output: 20 },
				{
					"gen_ai.output.messages": bareMessageOutput,
				},
			),
		})

		const rows = run(
			Compile.compileUnsafe(Integrations.aiTraceSpansQuery({ traceIds: [OVERSIZED_TRACE] }), {
				...params,
				limit: 10,
			}),
			Integrations.aiSessionSpansRowSchema,
		)
		expect(rows).toHaveLength(6)
		for (const row of rows) {
			for (const [key, value] of Rec.toEntries(row.spanAttributes)) {
				expect([...value].length, `${row.spanId}.${key}`).toBeLessThanOrEqual(
					Integrations.AI_SPAN_ATTRIBUTE_MAX_CHARS,
				)
			}
		}

		const byId = new Map(Arr.map(rows, (row) => [row.spanId, row]))
		const first = Integrations.mapAiSpan(
			Option.getOrThrow(Option.fromUndefinedOr(byId.get("5000000000000001"))),
		)
		expect(Arr.isArray(first.genAi.inputMessages)).toBe(true)
		if (Arr.isArray(first.genAi.inputMessages)) {
			expect(first.genAi.inputMessages).toHaveLength(8)
			expect(
				Arr.some(first.genAi.inputMessages, (m) =>
					Str.includes("Summarize the Q4 report")(JSON.stringify(m)),
				),
			).toBe(true)
		}
		expect(Arr.isArray(first.genAi.outputMessages)).toBe(true)
		if (Arr.isArray(first.genAi.outputMessages)) {
			const outText = JSON.stringify(first.genAi.outputMessages)
			expect(outText).toContain('"type":"reasoning"')
			expect(outText).toContain("Final answer:")
		}

		const second = Integrations.mapAiSpan(
			Option.getOrThrow(Option.fromUndefinedOr(byId.get("5000000000000002"))),
		)
		expect(JSON.stringify(second.genAi.outputMessages)).toContain('"id":"call_42"')
		expect(JSON.stringify(second.genAi.outputMessages)).toContain('"name":"run_sql"')

		const third = Integrations.mapAiSpan(
			Option.getOrThrow(Option.fromUndefinedOr(byId.get("5000000000000003"))),
		)
		expect(JSON.stringify(third.genAi.outputMessages)).toContain('"id":"call_99"')
		expect(JSON.stringify(third.genAi.outputMessages)).toContain('"name":"inspect_span"')

		const fourth = Integrations.mapAiSpan(
			Option.getOrThrow(Option.fromUndefinedOr(byId.get("5000000000000004"))),
		)
		expect(Arr.isArray(fourth.genAi.inputMessages)).toBe(true)
		expect(Arr.isArray(fourth.genAi.outputMessages)).toBe(true)

		const fifth = Integrations.mapAiSpan(
			Option.getOrThrow(Option.fromUndefinedOr(byId.get("5000000000000005"))),
		)
		expect(Arr.isArray(fifth.genAi.inputMessages)).toBe(true)
		expect(JSON.stringify(fifth.genAi.inputMessages)).toContain(
			'{"type":"text","content":"Describe these screenshots"}',
		)
		expect(JSON.stringify(fifth.genAi.inputMessages)).not.toContain("img-0-")
		expect(Arr.isArray(fifth.genAi.outputMessages)).toBe(true)
		expect(JSON.stringify(fifth.genAi.outputMessages)).toContain("Choice reply:")
		expect(fifth.genAi.responseFinishReasons).toEqual(["length"])

		const sixth = Integrations.mapAiSpan(
			Option.getOrThrow(Option.fromUndefinedOr(byId.get("5000000000000006"))),
		)
		expect(Arr.isArray(sixth.genAi.outputMessages)).toBe(true)
		expect(JSON.stringify(sixth.genAi.outputMessages)).toContain('"id":"call_obj"')
		expect(JSON.stringify(sixth.genAi.outputMessages)).toContain('\\"count\\":42')
	})
})
