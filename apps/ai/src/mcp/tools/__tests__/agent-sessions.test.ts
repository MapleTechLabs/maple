import { floor } from "@maple/math"
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest"
import { AI_SESSION_SPANS_MAX_SPANS } from "@maple/domain/http"
import { mapleToolCatalog, toInputSchema } from "../registry"
import { clipPayload, MCP_AGENT_SESSION_MAX_SPANS, offsetLabel } from "../../lib/agent-sessions"
import {
	installFakeWarehouse,
	readsTraceSpans,
	restoreWarehouse,
	type FixtureRule,
} from "../../__evals__/fake-warehouse"
import { aiSpanRow } from "../../__evals__/fixtures"
import { makeEvalRuntime, markdown, runToolDirect, type EvalRuntime } from "../../__evals__/eval-runtime"
import type { McpToolResult } from "../types"
import { Schema, Array as Arr, Record as Rec, String as Str } from "effect"
import { OrganizationFeatureFlagsService } from "@maple/backend/services/org/OrganizationFeatureFlagsService"
import { DISABLED_ORGANIZATION_FEATURE_FLAGS } from "@maple/domain/organization-feature-flags"
import {
	GetAgentSessionOutput,
	GetAgentSessionTranscriptOutput,
	ListAgentSessionsOutput,
} from "@maple/domain/mcp-outputs"

const SESSION_ID = "wrun_01KZTEST"
const EMPTY_SESSION_ID = "wrun_01KZEMPTY"
/** A session with a page after its first — the truncation path. */
const BIG_SESSION_ID = "wrun_01KZBIG"
const TRACE_ID = "7f3a4b5c6d7e8f901234567890abcdef"
/** Only reachable through a CSV filter that reached the SQL as trimmed entries. */
const CSV_SESSION_ID = "wrun_01KZCSV"
const WINDOW = { start_time: "2026-08-19 09:00:00", end_time: "2026-08-19 12:00:00" }

const listRow = {
	sessionId: SESSION_ID,
	vendorId: "eve",
	vendorVersion: "1",
	traceCount: 1,
	spanCount: 4,
	errorAgentSpans: 1,
	toolErrors: 1,
	turnErrors: 0,
	serviceNames: ["agent-runner"],
	models: ["gpt-5"],
	agentNames: ["maple"],
	firstAgentName: "maple",
	llmCalls: 2,
	toolCalls: 1,
	totalTokens: 1_600,
	inputTokens: 1_200,
	cacheReadTokens: 100,
	cacheWriteTokens: 0,
	outputTokens: 300,
	reasoningTokens: 0,
	cost: 0.02,
	agentStart: "2026-08-19 10:00:00.000000000",
	agentEnd: "2026-08-19 10:00:05.250000000",
	agentDurationMs: 5_000,
}

const sessionSpan = (
	spanId: string,
	spanName: string,
	timestamp: string,
	attributes: Record<string, string>,
	opts: { readonly statusCode?: string; readonly sessionId?: string } = {},
) =>
	aiSpanRow({
		spanId,
		spanName,
		traceId: TRACE_ID,
		parentSpanId: spanId === "1111111111111111" ? "" : "1111111111111111",
		timestamp,
		durationMs: 900,
		...(opts.statusCode === undefined ? undefined : { statusCode: opts.statusCode }),
		attributes: {
			"maple_ai.session.id": opts.sessionId ?? SESSION_ID,
			"maple_ai.vendor.id": "eve",
			...attributes,
		},
	})

/** One failed turn: an agent invocation, the call that asked for a tool, the
 *  tool span that failed, and the model's answer. */
const sessionSpanRows = [
	sessionSpan("1111111111111111", "invoke_agent maple", "2026-08-19 10:00:00.000000000", {
		"gen_ai.operation.name": "invoke_agent",
		"gen_ai.agent.name": "maple",
		"maple_ai.llm_call": "0",
	}),
	sessionSpan("2222222222222222", "chat gpt-5", "2026-08-19 10:00:00.500000000", {
		"gen_ai.operation.name": "chat",
		"gen_ai.request.model": "gpt-5",
		"gen_ai.response.model": "gpt-5",
		"gen_ai.usage.input_tokens": "1200",
		"gen_ai.usage.output_tokens": "300",
		"gen_ai.usage.cache_read.input_tokens": "100",
		"gen_ai.usage.cost": "0.02",
		// What the ingest gateway stamps on the call.
		"maple_ai.llm_call": "1",
		"maple_ai.usage.input_tokens": "1100",
		"maple_ai.usage.cache_read_tokens": "100",
		"maple_ai.usage.output_tokens": "300",
		"maple_ai.usage.cost": "0.02",
		"gen_ai.input.messages": JSON.stringify([
			{ role: "user", parts: [{ type: "text", content: "why is checkout failing?" }] },
		]),
		"gen_ai.output.messages": JSON.stringify([
			{ role: "assistant", parts: [{ type: "tool_call", id: "call_1", name: "run_sql" }] },
		]),
	}),
	sessionSpan(
		"3333333333333333",
		"execute_tool run_sql",
		"2026-08-19 10:00:02.000000000",
		{
			"gen_ai.operation.name": "execute_tool",
			"gen_ai.tool.name": "run_sql",
			"gen_ai.tool.call.id": "call_1",
			"gen_ai.tool.call.result": JSON.stringify({ error: "table orders does not exist" }),
			"error.type": "tool_error",
			"maple_ai.llm_call": "0",
			"maple_ai.tool_call": "1",
			"maple_ai.error": "1",
		},
		{ statusCode: "Error" },
	),
	sessionSpan("4444444444444444", "chat gpt-5", "2026-08-19 10:00:03.000000000", {
		"gen_ai.operation.name": "chat",
		"gen_ai.response.model": "gpt-5",
		"gen_ai.usage.input_tokens": "1400",
		"gen_ai.usage.output_tokens": "120",
		"maple_ai.llm_call": "1",
		"maple_ai.usage.input_tokens": "1400",
		"maple_ai.usage.output_tokens": "120",
	}),
]

/** A page that fills the read plus the row that proves a page follows — one
 *  turn, so the fixture stays about paging rather than about turns. */
const bigSpanId = (index: number) => `b${Str.padStart(15, "0")(index.toString(16))}`
const bigSpanTimestamp = (index: number) =>
	`2026-08-19 10:${Str.padStart(2, "0")(String(floor(index / 60)))}:${Str.padStart(2, "0")(String(index % 60))}.000000000`
const bigSessionSpanRows = [
	sessionSpan(
		bigSpanId(0),
		"invoke_agent maple",
		"2026-08-19 10:00:00.000000000",
		{ "gen_ai.operation.name": "invoke_agent", "gen_ai.agent.name": "maple", "maple_ai.llm_call": "0" },
		{ sessionId: BIG_SESSION_ID },
	),
	...Array.from({ length: AI_SESSION_SPANS_MAX_SPANS }, (_, index) =>
		sessionSpan(
			bigSpanId(index + 1),
			"chat gpt-5",
			bigSpanTimestamp(index + 1),
			{ "gen_ai.operation.name": "chat", "gen_ai.response.model": "gpt-5", "maple_ai.llm_call": "1" },
			{ sessionId: BIG_SESSION_ID },
		),
	),
]
/** The cursor the first page ends on — the second page's SQL names it. */
const BIG_PAGE_CURSOR_SPAN_ID = bigSpanId(AI_SESSION_SPANS_MAX_SPANS - 1)

// First match wins: the span reads over `traces` are told apart by the
// session ids their SQL names.
const scoreRow = (name: string, source: string, verdict: string, explanation: string) => ({
	timestamp: "2026-08-19 10:20:00.000000000",
	name,
	traceId: TRACE_ID,
	spanId: "2222222222222222",
	responseId: "",
	scope: "span",
	sessionId: "",
	scoreValue: 0,
	hasScore: 0,
	scoreLabel: verdict,
	verdict,
	explanation,
	errorType: "",
	annotatorKind: "llm",
	source,
	evaluatorVersion: "",
	judgeModel: "",
	serviceName: "agent-runner",
})

const fixtures: FixtureRule[] = [
	// The session's evaluation scores: by its traces only; the response read finds no responses.
	{ match: (sql) => Str.includes("GROUP BY responseId")(sql), rows: [] },
	{
		// A score read, not the sessions list's evaluation filter (which joins the trace index).
		match: (sql) => Str.includes("FROM ai_evaluations")(sql) && !Str.includes("ai_trace_index")(sql),
		rows: (sql) =>
			Str.includes(`IN ('${TRACE_ID}')`)(sql)
				? [
						scoreRow("Grounded answer", "otel", "fail", "Cites a table that does not exist"),
						scoreRow("Session check: Tool errors", "maple_check", "fail", "1 tool call failed"),
					]
				: [],
	},
	{ match: (sql) => Str.includes(EMPTY_SESSION_ID)(sql), rows: [] },
	{ match: (sql) => Str.includes(BIG_SESSION_ID)(sql), rows: bigSessionSpanRows },
	{ match: (sql) => readsTraceSpans(sql), rows: sessionSpanRows },
	{
		match: (sql) => /\bfrom\s+traces\b/i.test(sql),
		rows: [
			{
				// Sub-second, as a session's own bounds are: the pad the next-step
				// hint applies is what keeps the last spans inside it.
				startTime: "2026-08-19 10:00:00.000000000",
				endTime: "2026-08-19 10:00:05.250000000",
				spanCount: 4,
			},
		],
	},
	// The CSV filter, as the SQL names its entries: trimmed and one per value.
	{
		match: (sql) => Str.includes("'run_sql'")(sql) && Str.includes("'search_logs'")(sql),
		rows: [{ ...listRow, sessionId: CSV_SESSION_ID }],
	},
	{ match: (sql) => Str.includes("ai_trace_index")(sql), rows: [listRow] },
]

/** SQL the warehouse aborts on rather than answering with rows — a 413 is a
 *  driver failure, not a row set. */
let responseTooLargeFor: (sql: string) => boolean = () => false

let rt: EvalRuntime

beforeAll(() => {
	installFakeWarehouse(fixtures, (sql) => responseTooLargeFor(sql))
	rt = makeEvalRuntime()
})

afterEach(() => {
	responseTooLargeFor = () => false
})

afterAll(async () => {
	restoreWarehouse()
	await rt.dispose()
})

const result = async (name: string, params: Record<string, unknown>): Promise<McpToolResult> =>
	(await runToolDirect(rt, name, params)) as McpToolResult

const rendered = async (name: string, params: Record<string, unknown>): Promise<string> =>
	markdown(await result(name, params))

/** The cells of the rendered table row that opens with `first`. */
const rowCells = (text: string, first: string): ReadonlyArray<string> | undefined =>
	Arr.map(
		Arr.filter(Str.split("\n")(text), (line) => Str.startsWith("| ")(line)),
		(line) => Arr.map(Str.split(" | ")(Str.slice(1, -1)(line)), (cell) => Str.trim(cell)),
	).find((cells) => cells[0] === first)

describe("agent session parameter validation", () => {
	it("rejects a lone window bound — the pair is what makes the read a seek", async () => {
		const answer = await result("get_agent_session", {
			session_id: SESSION_ID,
			start_time: "2026-08-19 09:00:00",
		})
		expect(answer.isError).toBe(true)
		expect(markdown(answer)).toContain("start_time and end_time are a pair")
	})

	it("rejects a blank session id as a parameter error", async () => {
		expect(markdown(await result("get_agent_session", { session_id: "" }))).toContain(
			"Invalid parameters",
		)
	})

	// Agents reach for the singular more often than the list.
	it("takes `service` as the `services` list", async () => {
		const output = await rendered("list_agent_sessions", { ...WINDOW, service: "agent-runner" })
		expect(rowCells(output, SESSION_ID)).toBeDefined()
		expect(output).not.toContain("Invalid parameters")
	})

	it("does not publish the min/max bounds the page filters on", () => {
		const definition = mapleToolCatalog.find((entry) => entry.name === "list_agent_sessions")!
		const properties = Rec.keys(toInputSchema(definition.schema).properties ?? {})
		expect(Arr.filter(properties, (name) => /_(min|max)(_ms)?$/.test(name))).toEqual([])
	})
})

describe("clipPayload", () => {
	it("clips to the character budget and reports the true size in bytes", () => {
		expect(clipPayload(`${Str.repeat(20)("a")}é`, 5)).toBe("aaaaa… (22 bytes total)")
		expect(clipPayload("short", 5)).toBe("short")
	})
})

describe("offsetLabel", () => {
	it("carries seconds that round up to a minute into the minute", () => {
		expect(offsetLabel(119_600)).toBe("+2m0s")
		expect(offsetLabel(61_000)).toBe("+1m1s")
	})
})

describe("list_agent_sessions rendering", () => {
	it("renders the row and hands the session's own window to the next step", async () => {
		const answer = await result("list_agent_sessions", { ...WINDOW })
		const structured = Schema.decodeUnknownSync(ListAgentSessionsOutput)(answer.structuredContent)
		expect(structured.sessions[0]?.sessionId).toBe(SESSION_ID)
		const output = markdown(answer)
		const cells = rowCells(output, SESSION_ID)
		expect(cells?.[1]).toBe("maple")
		expect(cells?.[2]).toBe("eve")
		// Errors are agent/tool/turn, in that order.
		expect(cells?.[7]).toBe("1/1/0")
		// The hint is the row's bounds PADDED the way the page pads them: a row's
		// bounds are its agent spans' extent, and both read levels bound on
		// `Timestamp`, so handing them over verbatim would drop the app spans
		// around them — and the sub-second end with them.
		expect(output).toContain(
			`get_agent_session session_id="${SESSION_ID}" start_time="2026-08-19 08:59:00" end_time="2026-08-19 11:01:05"`,
		)
	})

	it("says how to continue when the page is full", async () => {
		const full = await rendered("list_agent_sessions", { ...WINDOW, limit: 1, offset: 4 })
		// The next page repeats the call, filters and all, from the next offset.
		expect(full).toMatch(
			/Next page: `list_agent_sessions start_time="[^"]+" end_time="[^"]+" sort_by="startTime" sort_dir="desc" limit=1 offset=5`/,
		)
		const partial = await rendered("list_agent_sessions", { ...WINDOW, limit: 2 })
		expect(partial).not.toContain("Next page:")
	})

	it("parses a comma-separated filter into the entries the SQL matches on", async () => {
		const output = await rendered("list_agent_sessions", { ...WINDOW, tools: "run_sql, search_logs" })
		expect(rowCells(output, CSV_SESSION_ID)?.[1]).toBe("maple")
	})
})

describe("list_agent_sessions evaluation filter", () => {
	const withFlags = (llmEvals: boolean) =>
		makeEvalRuntime(
			OrganizationFeatureFlagsService.fixed({ ...DISABLED_ORGANIZATION_FEATURE_FLAGS, llmEvals }),
		)
	const EVALUATION = { evaluation: "Context window", evaluation_verdict: "fail" }

	it("filters by an evaluator's verdict, and the next page repeats it", async () => {
		const enabled = withFlags(true)
		try {
			const answer = (await runToolDirect(enabled, "list_agent_sessions", {
				...WINDOW,
				...EVALUATION,
				limit: 1,
			})) as McpToolResult
			const structured = Schema.decodeUnknownSync(ListAgentSessionsOutput)(answer.structuredContent)
			expect(structured.filters.evaluation).toEqual({ name: "Context window", verdict: "fail" })
			expect(markdown(answer)).toContain('evaluation="Context window" evaluation_verdict="fail"')
		} finally {
			await enabled.dispose()
		}
	})

	it("refuses the filter outside the llmEvals rollout", async () => {
		const disabled = withFlags(false)
		try {
			const answer = (await runToolDirect(disabled, "list_agent_sessions", {
				...WINDOW,
				...EVALUATION,
			})) as McpToolResult
			expect(answer.isError).toBe(true)
			expect(markdown(answer)).toContain("needs LLM evals")
		} finally {
			await disabled.dispose()
		}
	})
})

describe("get_agent_session rendering", () => {
	it("renders the verdict, findings, tokens and tools of a failed session", async () => {
		const answer = await result("get_agent_session", { session_id: SESSION_ID, ...WINDOW })
		// One text block; the typed output travels as structuredContent, never as a mirror block.
		expect(answer.content).toHaveLength(1)
		const structured = Schema.decodeUnknownSync(GetAgentSessionOutput)(answer.structuredContent)
		expect(structured.verdict.status).not.toBe("clean")
		expect(structured.evidence?.traceId).toBe(TRACE_ID)
		const output = markdown(answer)
		// The checks are the reading: a heading with the counts even when nothing
		// needs attention, the failed tool as a row with what to do, and the
		// checks that passed named on one line.
		expect(output).toMatch(/### Checks \(\d+ failed · \d+ warnings? · \d+ passed · \d+ not checked\)/)
		expect(output).toMatch(
			/^\| (failed|warning) \| Tool errors \| .+ \| Fix the tool, or make its error text say what to do next\. \|$/m,
		)
		// A passed check is its name, on one line with the others that passed.
		expect(output).toMatch(/^Passed: .*Rate limits.*\.$/m)
		expect(Arr.every(structured.checks, (check) => check.status !== "passed")).toBe(true)
		expect(structured.passedChecks).toContain("Rate limits")
		expect(output).toContain("tool_error")
		expect(rowCells(output, "run_sql")?.[2]).toBe("1")
		expect(output).toContain("2 LLM calls")
		expect(output).toContain(`inspect_span trace_id="${TRACE_ID}"`)
	})

	it("lists the session's evaluation scores, without Maple's own checks", async () => {
		const answer = await result("get_agent_session", { session_id: SESSION_ID, ...WINDOW })
		const structured = Schema.decodeUnknownSync(GetAgentSessionOutput)(answer.structuredContent)
		expect(structured.scores?.total).toBe(1)
		expect(structured.scores?.items[0]).toMatchObject({ name: "Grounded answer", verdict: "fail" })
		const output = markdown(answer)
		expect(output).toContain("### Evaluation scores (1)")
		expect(rowCells(output, "Grounded answer")?.[3]).toBe("Cites a table that does not exist")
		expect(output).not.toContain("Session check: Tool errors")
	})

	// No window: the session's bounds are resolved from the id.
	it("resolves the session's own bounds when no window is given", async () => {
		const output = await rendered("get_agent_session", { session_id: SESSION_ID })
		expect(output).toContain("Window: 2026-08-19 10:00:00.000000000 to 2026-08-19 10:00:05.250000000")
	})

	it("answers an unknown session without inventing one", async () => {
		const output = await rendered("get_agent_session", { session_id: EMPTY_SESSION_ID, ...WINDOW })
		expect(output).toContain("No spans for AI agent session")
	})

	// A 413 on a page after the first is what the cap describes: the pages in
	// hand are the session's beginning, and the answer says so.
	it("keeps the pages in hand when a later page cannot be read", async () => {
		responseTooLargeFor = (sql) => Str.includes(BIG_PAGE_CURSOR_SPAN_ID)(sql)
		const output = await rendered("get_agent_session", { session_id: BIG_SESSION_ID, ...WINDOW })
		expect(output).toContain(
			`Loaded the first ${AI_SESSION_SPANS_MAX_SPANS.toLocaleString("en-US")} spans; the rest exceeded the response byte limit.`,
		)
		// The way out names an absolute bound: the last span in hand, so the next
		// call has something to narrow from.
		const lastLoaded = bigSpanTimestamp(AI_SESSION_SPANS_MAX_SPANS - 1)
		expect(output).toContain(`Pass start_time="${Str.slice(0, 19)(lastLoaded)}" with the same end_time`)
	})

	// Every page ends on a cursor, so the read stops on the span cap rather than
	// on the session — a different sentence, and a different way out.
	it("says so when the span cap, not the session, ended the read", async () => {
		const output = await rendered("get_agent_session", { session_id: BIG_SESSION_ID, ...WINDOW })
		expect(output).toContain(
			`Loaded the first ${MCP_AGENT_SESSION_MAX_SPANS.toLocaleString("en-US")} spans of this session (the cap)`,
		)
		expect(output).toContain("covers those spans only")
	})

	// The byte cap trips on ROW WEIGHT, and the sessions this tool exists for are
	// exactly the heavy ones — the same page at half the rows is the read the 413
	// asks for, and the session still loads whole.
	it("halves the page and retries when the first page is too large", async () => {
		responseTooLargeFor = (sql) => Str.includes(`LIMIT ${AI_SESSION_SPANS_MAX_SPANS + 1}`)(sql)
		const output = await rendered("get_agent_session", { session_id: SESSION_ID, ...WINDOW })
		expect(rowCells(output, "run_sql")?.[2]).toBe("1")
		expect(output).not.toContain("exceeded the response byte limit")
	})

	it("answers a first-page 413 with a way out", async () => {
		responseTooLargeFor = (sql) => Str.includes(BIG_SESSION_ID)(sql)
		const answer = await result("get_agent_session", { session_id: BIG_SESSION_ID, ...WINDOW })
		expect(answer.isError).toBe(true)
		expect(markdown(answer)).toContain("start_time/end_time")
	})
})

describe("get_agent_session_transcript", () => {
	it("reads the session step by step: prompt, the call that asked for a tool, the failed tool with its result", async () => {
		const answer = await result("get_agent_session_transcript", { session_id: SESSION_ID, ...WINDOW })
		const structured = Schema.decodeUnknownSync(GetAgentSessionTranscriptOutput)(answer.structuredContent)
		const kinds = Arr.map(structured.rows, (row) => row.kind)
		expect(kinds[0]).toBe("turn")
		expect(kinds).toContain("user")
		const tool = structured.rows.find((row) => row.kind === "tool")
		expect(tool?.toolName).toBe("run_sql")
		expect(tool?.failed).toBe(true)
		expect(tool?.result).toContain("table orders does not exist")
		expect(tool?.spanId).toBe("3333333333333333")
		expect(tool?.traceId).toBe(TRACE_ID)

		const output = markdown(answer)
		expect(output).toContain("user: why is checkout failing?")
		expect(output).toMatch(/tool run_sql FAILED .*table orders does not exist.* · span 3333333333333333/)
		expect(output).toContain(`inspect_span trace_id="${TRACE_ID}" span_id="3333333333333333"`)
	})

	it("lists the session's failures in time order when asked, each tagged with its turn", async () => {
		const answer = await result("get_agent_session_transcript", {
			session_id: SESSION_ID,
			...WINDOW,
			failed_only: true,
		})
		const structured = Schema.decodeUnknownSync(GetAgentSessionTranscriptOutput)(answer.structuredContent)
		expect(
			Arr.map(
				Arr.filter(structured.rows, (row) => row.kind !== "turn"),
				(row) => row.kind,
			),
		).toEqual(["tool"])
		const output = markdown(answer)
		expect(output).toMatch(/turn 1 · \[\+2\.0s\] tool run_sql FAILED/)
	})

	it("keeps a turn's failures under its header when one turn is asked for", async () => {
		const answer = await result("get_agent_session_transcript", {
			session_id: SESSION_ID,
			...WINDOW,
			failed_only: true,
			turn: 1,
		})
		const structured = Schema.decodeUnknownSync(GetAgentSessionTranscriptOutput)(answer.structuredContent)
		expect(structured.rows.at(-1)?.kind).toBe("tool")
		expect(markdown(answer)).not.toContain("Failures in time order")
	})

	it("does not call the first page a continuation", async () => {
		expect(
			await rendered("get_agent_session_transcript", { session_id: SESSION_ID, ...WINDOW }),
		).not.toContain("(continued)")
		const second = await rendered("get_agent_session_transcript", {
			session_id: SESSION_ID,
			...WINDOW,
			limit: 2,
			offset: 2,
		})
		expect(second).toContain("Turn 1 of 1 (continued)")
	})

	it("filters by text, and says so when nothing matches", async () => {
		const hit = Schema.decodeUnknownSync(GetAgentSessionTranscriptOutput)(
			(
				await result("get_agent_session_transcript", {
					session_id: SESSION_ID,
					...WINDOW,
					search: "ORDERS",
				})
			).structuredContent,
		)
		expect(Arr.some(hit.rows, (row) => row.kind === "tool")).toBe(true)
		const miss = await rendered("get_agent_session_transcript", {
			session_id: SESSION_ID,
			...WINDOW,
			search: "no such words",
		})
		expect(miss).toContain('No step mentions "no such words"')
	})

	it("pages the steps and hands over the call for the next page", async () => {
		const output = await rendered("get_agent_session_transcript", {
			session_id: SESSION_ID,
			...WINDOW,
			limit: 2,
		})
		expect(output).toMatch(/get_agent_session_transcript session_id="wrun_01KZTEST" .*limit=2 offset=2/)
	})

	it("rejects a turn the session does not have, naming the range", async () => {
		const answer = await result("get_agent_session_transcript", {
			session_id: SESSION_ID,
			...WINDOW,
			turn: 9,
		})
		expect(answer.isError).toBe(true)
		expect(markdown(answer)).toContain("numbered 1 to 1")
	})

	it("answers an unknown session without inventing one", async () => {
		const output = await rendered("get_agent_session_transcript", {
			session_id: EMPTY_SESSION_ID,
			...WINDOW,
		})
		expect(output).toContain("No spans for AI agent session")
	})
})
