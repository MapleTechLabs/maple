// SAFETY-FILE: JSON in this test is emitted by the fixture or unit under test before its fields are asserted.
// Write-filter/read-guard sync for `ai_trace_index`.
//
// The rollups doc records the failure mode this exists for: a materialized
// view whose write filter and read fast-path agree with each other and
// disagree with reality sits at 0 rows forever, and every SQL-text test still
// passes (`span_metrics_calls_hourly` did exactly that). Agent Sessions
// detection reads `ai_trace_index` exclusively, so an MV that never fires
// renders the page permanently empty while looking healthy.
//
// So this suite proves rows, not text: it inserts vendor-stamped spans into
// `traces` on a database built by replaying the real migration chain, then
// asserts the MV materialized them — per column, because a `TO`-table view
// maps by NAME, so what the write filter admits and what each alias resolves
// to are facts only a real insert settles — and finally runs the real compiled
// list query end to end over the same data.

import { floor as mathFloor } from "@maple/math"
import { afterAll, assert, beforeAll, describe, it } from "@effect/vitest"
import { DateTime, Array as Arr, Effect, Option, Record as Rec, String as Str } from "effect"
import { compileUnsafe } from "@maple-dev/effect-orm/clickhouse"
import {
	MAPLE_AI_SESSION_ID_ATTR,
	MAPLE_AI_TRACE_SESSION_PREFIX,
	MAPLE_AI_VENDOR_ID_ATTR,
	MAPLE_AI_VENDOR_VERSION_ATTR,
} from "@maple/domain/gen-ai"
import { genAiErrorFingerprintText } from "@maple/domain/tinybird/gen-ai-columns"
import * as Integrations from "@maple/query-engine-integrations"
import type { AiSessionPageOpts } from "@maple/query-engine-integrations"
import { normalizeSqlForClickHouseClient } from "@maple/query-engine/execution"
import {
	aiGatewayStamps,
	applyRealMigrations,
	clickhouseE2eEnabled,
	clickhouseExec,
	uniqueDatabase,
} from "../../testing/clickhouse-e2e-support"
import { defined } from "../../testing/defined"
import { OrgId } from "@maple/primitives"

const database = uniqueDatabase("maple_ai_trace_index_e2e")
const ORG_ID = OrgId.make("org_ai_trace_index_e2e")

// Anchored to now, not a calendar date: `traces` and `ai_trace_index` both
// carry a 30-day TTL enforced at insert, and a hardcoded date would one day
// silently drop every seed and let the suite compare nothing to nothing.
const HOUR_MS = 3_600_000
// Floored to a whole second so the ONE seed that carries a fraction carries it
// on purpose — see `SESSIONLESS_SPAN`. `Date.now()` has millisecond precision,
// and letting it through would make every bound fractional and prove nothing.
const BASE_MS = mathFloor((DateTime.nowUnsafe().epochMilliseconds - 2 * HOUR_MS) / 1000) * 1000

// Milliseconds kept, not truncated to the second: `agentEnd` comes back off a
// DateTime64(9) column and the fan-out is bounded by that literal, so a seed at
// a fractional instant is the only thing that proves `Timestamp <= '{fanOutEnd}'`
// still admits the very row that produced it.
const chDateTime = (epochMs: number): string =>
	Str.slice(0, 23)(Str.replace("T", " ")(DateTime.formatIso(DateTime.makeUnsafe(epochMs))))

/** The same instant as `ai_trace_index` renders it: DateTime64(9), so the
 *  millisecond literal above padded out to nanoseconds. */
const chTimestamp = (epochMs: number): string => `${chDateTime(epochMs)}000000`

// Backslashes too: a JSON payload's `\n` has to reach the span as the two
// characters it is, not as the newline a ClickHouse literal reads it as.
const quote = (value: string): string =>
	`'${Str.replaceAll("'", "\\'")(Str.replaceAll("\\", "\\\\")(value))}'`

const FOREIGN_ORG_ID = OrgId.make("org_ai_trace_index_e2e_other")

const SESSION_ID = `${ORG_ID}:inv-e2e-1`
const AGENT_TRACE = "aitraceindexe2e000000000000000001"
const SESSIONLESS_TRACE = "aitraceindexe2e000000000000000002"
const PLAIN_TRACE = "aitraceindexe2e000000000000000003"
/** A second trace of the SAME session — the reason the list groups traces. */
const AGENT_TRACE_2 = "aitraceindexe2e000000000000000005"
/** A third, hours past the caller's `endTime`: same session id, out of range. */
const AGENT_TRACE_3 = "aitraceindexe2e000000000000000006"

interface SeedSpan {
	readonly traceId: string
	readonly spanId: string
	readonly parentSpanId?: string
	readonly name?: string
	readonly ms: number
	readonly service: string
	readonly status: string
	/** Carried onto the index truncated since migration 0032. */
	readonly statusMessage?: string
	readonly attrs: Readonly<Record<string, string>>
	readonly resource?: Readonly<Record<string, string>>
}

const PRODUCTION = { "deployment.environment.name": "production" }

// The turn-owning span of the eve session: the only one of its trace that
// carries the session key, which is why resolution is per-TRACE. It names the
// agent, and it ROLLS UP the usage of the chat call beneath it, bucket for
// bucket — the shape several frameworks emit, and the reason a naive sum reads
// 300 tokens where 150 were billed. The gateway stamps usage on the chat alone,
// so this row reads none.
const AGENT_TURN_SPAN: SeedSpan = {
	traceId: AGENT_TRACE,
	spanId: "span-agent-1",
	name: "invoke_agent slack-agent",
	ms: BASE_MS,
	service: "agent-service",
	status: "Ok",
	attrs: {
		[MAPLE_AI_VENDOR_ID_ATTR]: "eve",
		[MAPLE_AI_VENDOR_VERSION_ATTR]: "1",
		[MAPLE_AI_SESSION_ID_ATTR]: SESSION_ID,
		"gen_ai.operation.name": "invoke_agent",
		"gen_ai.agent.name": "slack-agent",
		"gen_ai.provider.name": "openrouter",
		"gen_ai.usage.input_tokens": "100",
		"gen_ai.usage.cache_read.input_tokens": "40",
		"gen_ai.usage.output_tokens": "50",
		"gen_ai.usage.reasoning.output_tokens": "10",
		"gen_ai.usage.cost": "0.02",
		...aiGatewayStamps({ agentName: "slack-agent" }),
	},
	resource: PRODUCTION,
}

// The model call under the turn span: the index row that carries the model,
// and the deepest reporter of the 150 tokens the turn span repeats. Served
// through OpenRouter, whose prompt figure already contains the cached tokens
// and whose completion figure contains the reasoning — so the gateway carved
// the 40 and the 10 back out of them, and the row still reads 150.
const AGENT_CHAT_SPAN: SeedSpan = {
	traceId: AGENT_TRACE,
	spanId: "span-chat-1",
	parentSpanId: "span-agent-1",
	name: "chat claude-sonnet-5",
	ms: BASE_MS + 1_000,
	service: "agent-service",
	status: "Ok",
	attrs: {
		[MAPLE_AI_VENDOR_ID_ATTR]: "eve",
		"gen_ai.operation.name": "chat",
		"gen_ai.provider.name": "openrouter",
		"gen_ai.request.model": "claude-sonnet-5",
		"gen_ai.response.model": "claude-sonnet-5-20260101",
		"gen_ai.response.id": "gen-e2e-1",
		"gen_ai.usage.input_tokens": "100",
		"gen_ai.usage.cache_read.input_tokens": "40",
		"gen_ai.usage.output_tokens": "50",
		"gen_ai.usage.reasoning.output_tokens": "10",
		"gen_ai.usage.cost": "0.02",
		...aiGatewayStamps({
			llmCall: true,
			model: "claude-sonnet-5-20260101",
			responseId: "gen-e2e-1",
			usage: [60, 40, 0, 40, 10],
			cost: "0.02",
		}),
	},
	resource: PRODUCTION,
}

// The gateway's own trace of that same call, forwarded into the session
// (OpenRouter Broadcast): a separate trace, the same response id, the usage
// repeated, and a higher price than the app's SDK saw. One call, not two —
// and the session takes the larger claim for its cost.
const MIRROR_TRACE = "aitraceindexe2e000000000000000007"
const MIRROR_CALL_SPAN: SeedSpan = {
	traceId: MIRROR_TRACE,
	spanId: "span-mirror-1",
	name: "LLM Generation",
	ms: BASE_MS + 1_100,
	service: "openrouter",
	status: "Ok",
	attrs: {
		[MAPLE_AI_VENDOR_ID_ATTR]: "openrouter",
		[MAPLE_AI_SESSION_ID_ATTR]: SESSION_ID,
		"gen_ai.operation.name": "chat",
		"gen_ai.provider.name": "openrouter",
		"gen_ai.request.model": "claude-sonnet-5",
		"gen_ai.response.model": "claude-sonnet-5-20260101",
		"gen_ai.response.id": "gen-e2e-1",
		"gen_ai.usage.input_tokens": "100",
		"gen_ai.usage.input_tokens.cached": "40",
		"gen_ai.usage.output_tokens": "50",
		"gen_ai.usage.output_tokens.reasoning": "10",
		"gen_ai.usage.total_cost": "0.03",
		...aiGatewayStamps({
			llmCall: true,
			model: "claude-sonnet-5-20260101",
			responseId: "gen-e2e-1",
			usage: [60, 40, 0, 40, 10],
			cost: "0.03",
		}),
	},
}

// The gateway's provider attempt under its call: a model span that reports no
// usage while its parent does — the same call seen again, never a call of its
// own.
const MIRROR_ATTEMPT_SPAN: SeedSpan = {
	traceId: MIRROR_TRACE,
	spanId: "span-mirror-2",
	parentSpanId: "span-mirror-1",
	name: "provider attempt 1: Anthropic",
	ms: BASE_MS + 1_150,
	service: "openrouter",
	status: "Ok",
	attrs: {
		[MAPLE_AI_VENDOR_ID_ATTR]: "openrouter",
		"gen_ai.operation.name": "chat",
		"gen_ai.response.id": "gen-e2e-1:attempt-0",
		...aiGatewayStamps({ llmCall: true, responseId: "gen-e2e-1:attempt-0" }),
	},
}

// A tool call under the turn span that failed by status: the index row that
// carries the tool, and the session's one failed agent span. It is also the one
// span here with everything migration 0032 extracts — a failure type, a status
// message, and the description the tool gave the model.
const AGENT_TOOL_SPAN: SeedSpan = {
	traceId: AGENT_TRACE,
	spanId: "span-tool-1",
	parentSpanId: "span-agent-1",
	name: "execute_tool search_traces",
	ms: BASE_MS + 2_000,
	service: "agent-service",
	status: "Error",
	statusMessage: "search timed out",
	attrs: {
		[MAPLE_AI_VENDOR_ID_ATTR]: "eve",
		"gen_ai.operation.name": "execute_tool",
		"gen_ai.tool.name": "search_traces",
		"error.type": "TimeoutError",
		"gen_ai.tool.description": "Search traces by attribute.",
		...aiGatewayStamps({
			toolCall: true,
			error: true,
			toolName: "search_traces",
			toolDescription: "Search traces by attribute.",
		}),
	},
	resource: PRODUCTION,
}

// A second agent span on the SAME trace, stamped by the SDK the agent calls
// through and carrying no session id — an index row whose `SessionId` is ''.
// `max(SessionId)` per trace is what keeps the trace under the eve session, and
// the vendor `argMin` is what keeps the row's vendor `eve` (version 1) rather
// than the alphabetically-later `vercel_ai_sdk` (version 5).
const AGENT_SDK_SPAN: SeedSpan = {
	traceId: AGENT_TRACE,
	spanId: "span-agent-1b",
	ms: BASE_MS + 5_000,
	service: "agent-service",
	status: "Ok",
	attrs: {
		[MAPLE_AI_VENDOR_ID_ATTR]: "vercel_ai_sdk",
		[MAPLE_AI_VENDOR_VERSION_ATTR]: "5",
		...aiGatewayStamps({}),
	},
}

// A plain child of the agent trace, BEFORE its first agent span: no `maple_ai.*`
// at all, so it is in `traces` and NOT in the index. It is what the
// fan-out's pad exists for, and what makes `spanCount` bigger than the number of
// agent spans — the full agent context the page promises.
const AGENT_CHILD_SPAN: SeedSpan = {
	traceId: AGENT_TRACE,
	spanId: "span-agent-1c",
	ms: BASE_MS - 50,
	service: "web-service",
	status: "Ok",
	attrs: { "http.request.method": "GET" },
}

// A second TRACE of the same session — the join that makes `traceCount` 2.
//
// It names a SECOND agent, and names it deliberately: `critic-agent` sorts
// before `slack-agent`, so a heading taken from the orderless `agentNames` set
// can land on it, while the session's earliest named span is the `slack-agent`
// turn 30 seconds earlier. `firstAgentName` has to resolve across traces, not
// just within one.
const AGENT_TURN_2_SPAN: SeedSpan = {
	traceId: AGENT_TRACE_2,
	spanId: "span-agent-3",
	ms: BASE_MS + 30_000,
	service: "agent-service",
	status: "Ok",
	attrs: {
		[MAPLE_AI_VENDOR_ID_ATTR]: "eve",
		[MAPLE_AI_SESSION_ID_ATTR]: SESSION_ID,
		"gen_ai.agent.name": "critic-agent",
		...aiGatewayStamps({ agentName: "critic-agent" }),
	},
}

// The sessionless agent trace, at a FRACTIONAL instant: it is the page's latest
// agent span, so its timestamp is `fanOutEnd`, and stage two's
// `Timestamp <= '{fanOutEnd}'` has to admit the row it was measured from. A
// millisecond dropped anywhere in that round trip erases this session.
//
// Vercel AI SDK dialect with no operation name: the model call by the
// gateway's legacy-scope rule (`ai.*.doGenerate`), identified by `ai.model.id`,
// measured off `ai.usage.*`, and in the environment under the DEPRECATED
// semconv spelling.
const SESSIONLESS_SPAN: SeedSpan = {
	traceId: SESSIONLESS_TRACE,
	spanId: "span-agent-2",
	name: "ai.generateText.doGenerate",
	ms: BASE_MS + 60_123,
	service: "agent-service",
	status: "Error",
	attrs: {
		[MAPLE_AI_VENDOR_ID_ATTR]: "vercel_ai_sdk",
		"ai.model.id": "gpt-5",
		"ai.usage.promptTokens": "10",
		// The SDK re-sums the prompt, so the 4 cached are inside the 10.
		"ai.usage.cachedInputTokens": "4",
		"ai.usage.completionTokens": "5",
		...aiGatewayStamps({ llmCall: true, error: true, model: "gpt-5", usage: [6, 4, 0, 5, 0] }),
	},
	resource: { "deployment.environment": "staging" },
}

// No `maple_ai.*`: must NOT materialize, and must not be detected as a session.
const PLAIN_SPAN: SeedSpan = {
	traceId: PLAIN_TRACE,
	spanId: "span-plain-1",
	ms: BASE_MS + 120_000,
	service: "web-service",
	status: "Ok",
	attrs: { "http.request.method": "GET" },
}

// The same session id, hours before the caller's `startTime`. The page cannot rank
// it, so its trace must not reach the aggregation either — stage two's index
// levels are bounded by the PAGE, and a trace merged in there would inflate a
// count for a window the user did not ask about.
const EARLY_TURN_SPAN: SeedSpan = {
	traceId: AGENT_TRACE_3,
	spanId: "span-agent-4",
	ms: BASE_MS - 3 * HOUR_MS,
	service: "agent-service",
	status: "Ok",
	attrs: {
		[MAPLE_AI_VENDOR_ID_ATTR]: "eve",
		[MAPLE_AI_SESSION_ID_ATTR]: SESSION_ID,
		...aiGatewayStamps({}),
	},
}

const SEED_SPANS: ReadonlyArray<SeedSpan> = [
	AGENT_TURN_SPAN,
	AGENT_CHAT_SPAN,
	MIRROR_CALL_SPAN,
	MIRROR_ATTEMPT_SPAN,
	AGENT_TOOL_SPAN,
	AGENT_SDK_SPAN,
	AGENT_CHILD_SPAN,
	AGENT_TURN_2_SPAN,
	SESSIONLESS_SPAN,
	PLAIN_SPAN,
	EARLY_TURN_SPAN,
]

// A vendor span under ANOTHER org: it must materialize under its own OrgId —
// the one by-name mapping mistake with cross-tenant consequences — and the
// org-scoped list query below must never surface it.
const FOREIGN_SPAN: SeedSpan = {
	traceId: "aitraceindexe2e000000000000000004",
	spanId: "span-foreign-1",
	ms: BASE_MS + 180_000,
	service: "agent-service",
	status: "Ok",
	attrs: { [MAPLE_AI_VENDOR_ID_ATTR]: "eve", ...aiGatewayStamps({}) },
}

// One tool's calls under a third org, so no session read above sees them. The
// first two fail the way an agent framework that catches a tool's error records
// it: an `Ok` span naming `error.type`, no status message, and the error only in
// the call's result, as JSON. They differ by nothing but an array index, which
// is one mistake — one fingerprint.
const TOOL_FAILURE_ORG_ID = OrgId.make("org_ai_trace_index_e2e_tool_failures")
const TOOL_FAILURE_TRACE = "aitraceindexe2e000000000000000008"

const missingKeyResult = (index: number): string =>
	JSON.stringify({ result: `Invalid tool input: Missing key\n  at ["evidence"][${index}]["traceIds"]` })

const toolCallSpan = (
	spanId: string,
	offsetMs: number,
	fields: Pick<SeedSpan, "status" | "statusMessage" | "attrs">,
): SeedSpan => ({
	traceId: TOOL_FAILURE_TRACE,
	spanId,
	name: "execute_tool submit_findings",
	ms: BASE_MS + 240_000 + offsetMs,
	service: "agent-service",
	...fields,
	attrs: {
		[MAPLE_AI_VENDOR_ID_ATTR]: "eve",
		"gen_ai.operation.name": "execute_tool",
		"gen_ai.tool.name": "submit_findings",
		...aiGatewayStamps({ toolCall: true, toolName: "submit_findings" }),
		...fields.attrs,
	},
})

const MISSING_KEY_0_SPAN = toolCallSpan("span-tool-failure-1", 0, {
	status: "Ok",
	attrs: {
		"error.type": "tool_error",
		"gen_ai.tool.call.result": missingKeyResult(0),
		...aiGatewayStamps({
			toolCall: true,
			error: true,
			toolName: "submit_findings",
			toolErrorResult: missingKeyResult(0),
		}),
	},
})
const MISSING_KEY_1_SPAN = toolCallSpan("span-tool-failure-2", 1_000, {
	status: "Ok",
	attrs: {
		"error.type": "tool_error",
		"gen_ai.tool.call.result": missingKeyResult(1),
		...aiGatewayStamps({
			toolCall: true,
			error: true,
			toolName: "submit_findings",
			toolErrorResult: missingKeyResult(1),
		}),
	},
})
// A failure described only by its status, as other frameworks record one: no
// result, so the status message is what it is fingerprinted by.
const STATUS_ONLY_FAILURE_SPAN = toolCallSpan("span-tool-failure-3", 2_000, {
	status: "Error",
	statusMessage: "effect-agent.execute_tool: Tool execution reached a failed terminal state",
	attrs: aiGatewayStamps({ toolCall: true, error: true, toolName: "submit_findings" }),
})
// A call that succeeded: its result is a payload, not a failure, so the index
// carries neither the result nor a fingerprint.
const TOOL_SUCCESS_SPAN = toolCallSpan("span-tool-success-1", 3_000, {
	status: "Ok",
	attrs: {
		"gen_ai.tool.call.result": JSON.stringify({ result: "3 findings recorded" }),
		...aiGatewayStamps({ toolCall: true, toolName: "submit_findings" }),
	},
})

const TOOL_FAILURE_ORG_SPANS: ReadonlyArray<SeedSpan> = [
	MISSING_KEY_0_SPAN,
	MISSING_KEY_1_SPAN,
	STATUS_ONLY_FAILURE_SPAN,
	TOOL_SUCCESS_SPAN,
]

// The netting shapes, under a fourth org so no read above sees them.
//
// A reused Strands agent across two requests: each `invoke_agent` reports the
// agent's accumulated usage, over an event-loop span that reports nothing, over
// the one chat it ran — 204 + 44 + 269 + 78 = 595 tokens, where the roll-ups
// alone claim 843 more. The gateway stamps usage on the chats alone, so the
// list sums them with nothing to net.
//
// And a gateway request that failed at every provider: the generation and its
// provider attempt are both model spans with no usage, one call.
const NETTING_ORG_ID = OrgId.make("org_ai_trace_index_e2e_netting")
const NETTING_SESSION_ID = `${NETTING_ORG_ID}:strands-reused`
const FAILED_GATEWAY_TRACE = "aitraceindexe2e000000000000000010"

const strandsTurn = (turn: number, agent: [number, number], chat: [number, number]): SeedSpan[] => {
	const traceId = `aitraceindexe2e00000000000000002${turn}`
	const strands = { [MAPLE_AI_VENDOR_ID_ATTR]: "strands" }
	return [
		{
			traceId,
			spanId: `span-strands-agent-${turn}`,
			name: "invoke_agent assistant",
			ms: BASE_MS + 400_000 + turn * 10_000,
			service: "strands-service",
			status: "Ok",
			attrs: {
				...strands,
				[MAPLE_AI_SESSION_ID_ATTR]: NETTING_SESSION_ID,
				"gen_ai.operation.name": "invoke_agent",
				"gen_ai.agent.name": "assistant",
				"gen_ai.usage.input_tokens": String(agent[0]),
				"gen_ai.usage.output_tokens": String(agent[1]),
				...aiGatewayStamps({ agentName: "assistant" }),
			},
		},
		{
			traceId,
			spanId: `span-strands-cycle-${turn}`,
			parentSpanId: `span-strands-agent-${turn}`,
			name: "execute_event_loop_cycle",
			ms: BASE_MS + 400_000 + turn * 10_000 + 1,
			service: "strands-service",
			status: "Ok",
			attrs: {
				...strands,
				"gen_ai.operation.name": "execute_event_loop_cycle",
				...aiGatewayStamps({}),
			},
		},
		{
			traceId,
			spanId: `span-strands-chat-${turn}`,
			parentSpanId: `span-strands-cycle-${turn}`,
			name: "chat",
			ms: BASE_MS + 400_000 + turn * 10_000 + 2,
			service: "strands-service",
			status: "Ok",
			attrs: {
				...strands,
				"gen_ai.operation.name": "chat",
				"gen_ai.request.model": "gpt-4o-mini",
				"gen_ai.usage.input_tokens": String(chat[0]),
				"gen_ai.usage.output_tokens": String(chat[1]),
				...aiGatewayStamps({
					llmCall: true,
					model: "gpt-4o-mini",
					usage: [chat[0], 0, 0, chat[1], 0],
				}),
			},
		},
	]
}

const NETTING_ORG_SPANS: ReadonlyArray<SeedSpan> = [
	...strandsTurn(0, [204, 44], [204, 44]),
	...strandsTurn(1, [473, 122], [269, 78]),
	{
		traceId: FAILED_GATEWAY_TRACE,
		spanId: "span-gateway-generation",
		name: "LLM Generation",
		ms: BASE_MS + 500_000,
		service: "openrouter",
		status: "Error",
		attrs: {
			[MAPLE_AI_VENDOR_ID_ATTR]: "openrouter",
			"gen_ai.operation.name": "chat",
			"gen_ai.request.model": "openai/gpt-4o-mini",
			"gen_ai.response.id": "gen-e2e-failed",
			...aiGatewayStamps({
				llmCall: true,
				error: true,
				model: "openai/gpt-4o-mini",
				responseId: "gen-e2e-failed",
			}),
		},
	},
	{
		traceId: FAILED_GATEWAY_TRACE,
		spanId: "span-gateway-attempt",
		parentSpanId: "span-gateway-generation",
		name: "provider attempt 1: OpenAI",
		ms: BASE_MS + 500_001,
		service: "openrouter",
		status: "Error",
		attrs: {
			[MAPLE_AI_VENDOR_ID_ATTR]: "openrouter",
			"gen_ai.operation.name": "chat",
			"gen_ai.response.id": "gen-e2e-failed:attempt-0",
			...aiGatewayStamps({ llmCall: true, error: true, responseId: "gen-e2e-failed:attempt-0" }),
		},
	},
]

// One long agent run, under an org of its own: a single trace whose agent span
// wraps a model call per step. The netting looks every reporter's ancestors
// and claims up in tables as long as the trace, and a lookup that copied the
// table per reporter put a trace this size past the list read's memory
// ceiling in production.
const WIDE_ORG_ID = OrgId.make("org_ai_trace_index_e2e_wide")
const WIDE_TRACE = "aitraceindexe2e000000000000000030"
const WIDE_TRACE_CALLS = 1_500
const WIDE_ORG_SPANS: ReadonlyArray<SeedSpan> = [
	{
		traceId: WIDE_TRACE,
		spanId: "span-wide-agent",
		name: "invoke_agent crawler",
		ms: BASE_MS + 600_000,
		service: "strands-service",
		status: "Ok",
		attrs: {
			[MAPLE_AI_VENDOR_ID_ATTR]: "strands",
			"gen_ai.operation.name": "invoke_agent",
			"gen_ai.agent.name": "crawler",
			...aiGatewayStamps({ agentName: "crawler" }),
		},
	},
	...Array.from({ length: WIDE_TRACE_CALLS }, (_, call) => ({
		traceId: WIDE_TRACE,
		spanId: `span-wide-chat-${call}`,
		parentSpanId: "span-wide-agent",
		name: "chat",
		ms: BASE_MS + 600_001 + call,
		service: "strands-service",
		status: "Ok",
		attrs: {
			[MAPLE_AI_VENDOR_ID_ATTR]: "strands",
			"gen_ai.operation.name": "chat",
			"gen_ai.request.model": "gpt-4o-mini",
			...aiGatewayStamps({ llmCall: true, model: "gpt-4o-mini", usage: [10, 0, 0, 2, 0] }),
		},
	})),
]

// Traces the session rule sorts, under a fifth org, stamped as the gateway
// stamps them: a sessionless plumbing span (a Spring AI advisor) that is no
// session, a LangSmith OTel `chain` over LangGraph's `tools` node beside the
// real tool calls, and a tool server's lone tool call.
const SESSION_RULE_ORG_ID = OrgId.make("org_ai_trace_index_e2e_session_rule")
const PLUMBING_TRACE = "aitraceindexe2e000000000000000030"
const LANGGRAPH_TRACE = "aitraceindexe2e000000000000000031"
/** A tool server's own trace: one tool call, no session id, model or agent. */
const TOOL_ONLY_TRACE = "aitraceindexe2e000000000000000032"

const sessionRuleSpan = (
	traceId: string,
	spanId: string,
	name: string,
	offsetMs: number,
	vendor: string,
	attrs: Readonly<Record<string, string>>,
): SeedSpan => ({
	traceId,
	spanId,
	name,
	ms: BASE_MS + 600_000 + offsetMs,
	service: "session-rule-service",
	status: "Ok",
	attrs: { [MAPLE_AI_VENDOR_ID_ATTR]: vendor, ...attrs },
})

const SESSION_RULE_ORG_SPANS: ReadonlyArray<SeedSpan> = [
	sessionRuleSpan(
		PLUMBING_TRACE,
		"span-advisor",
		"spring_ai chat_client advisor",
		0,
		"spring_ai",
		aiGatewayStamps({}),
	),
	sessionRuleSpan(LANGGRAPH_TRACE, "span-lg-agent", "invoke_agent weather", 10, "langchain", {
		"gen_ai.operation.name": "invoke_agent",
		...aiGatewayStamps({ agentName: "weather" }),
	}),
	sessionRuleSpan(LANGGRAPH_TRACE, "span-lg-tools", "tools", 11, "langchain", {
		"gen_ai.operation.name": "chain",
		...aiGatewayStamps({}),
	}),
	sessionRuleSpan(LANGGRAPH_TRACE, "span-lg-tool", "get_weather", 13, "langchain", {
		"gen_ai.operation.name": "execute_tool",
		...aiGatewayStamps({ toolCall: true, toolName: "get_weather" }),
	}),
	sessionRuleSpan(
		LANGGRAPH_TRACE,
		"span-lg-sdk-tool",
		"ai.toolCall",
		14,
		"vercel_ai_sdk",
		aiGatewayStamps({ toolCall: true }),
	),
	sessionRuleSpan(TOOL_ONLY_TRACE, "span-tool-only", "execute_tool search", 20, "unknown:genai", {
		"gen_ai.operation.name": "execute_tool",
		...aiGatewayStamps({ toolCall: true, toolName: "search" }),
	}),
]

const chMap = (attrs: Readonly<Record<string, string>>): string =>
	`map(${Arr.join(
		Arr.flatMap(Rec.toEntries(attrs), ([key, value]) => [quote(key), quote(value)]),
		", ",
	)})`

const seed = async (): Promise<void> => {
	const rows = Arr.join(
		Arr.map(
			[
				...Arr.map(SEED_SPANS, (span) => [ORG_ID, span] as const),
				[FOREIGN_ORG_ID, FOREIGN_SPAN] as const,
				...Arr.map(TOOL_FAILURE_ORG_SPANS, (span) => [TOOL_FAILURE_ORG_ID, span] as const),
				...Arr.map(NETTING_ORG_SPANS, (span) => [NETTING_ORG_ID, span] as const),
				...Arr.map(WIDE_ORG_SPANS, (span) => [WIDE_ORG_ID, span] as const),
				...Arr.map(SESSION_RULE_ORG_SPANS, (span) => [SESSION_RULE_ORG_ID, span] as const),
			],
			([orgId, span]) =>
				`(${quote(orgId)}, ${quote(chDateTime(span.ms))}, ${quote(span.traceId)}, ${quote(span.spanId)}, ${quote(span.parentSpanId ?? "")}, ${quote(span.name ?? "agent turn")}, 'Internal', ${quote(span.service)}, 1000000, ${quote(span.status)}, ${quote(span.statusMessage ?? "")}, 1, ${chMap(span.attrs)}, ${chMap(span.resource ?? {})})`,
		),
		"\n,",
	)

	await clickhouseExec(
		`INSERT INTO traces
		 (OrgId, Timestamp, TraceId, SpanId, ParentSpanId, SpanName, SpanKind, ServiceName, Duration, StatusCode, StatusMessage, SampleRate, SpanAttributes, ResourceAttributes)
		 VALUES\n${rows}`,
		database,
	)
}

const runJson = async (
	sql: string,
	settings: Readonly<Record<string, string>> = {},
): Promise<ReadonlyArray<Record<string, unknown>>> => {
	const body = await clickhouseExec(normalizeSqlForClickHouseClient(sql), database, {
		default_format: "JSON",
		output_format_json_quote_64bit_integers: "0",
		...settings,
	})
	const parsed = JSON.parse(body) as {
		readonly data?: ReadonlyArray<Record<string, unknown>>
	}
	return parsed.data ?? []
}

describe.skipIf(!clickhouseE2eEnabled)("ai_trace_index materialization", () => {
	beforeAll(async () => {
		await clickhouseExec(`CREATE DATABASE ${database}`)
		await applyRealMigrations(database)
		await seed()
	}, 180_000)

	afterAll(async () => {
		await clickhouseExec(`DROP DATABASE IF EXISTS ${database}`)
	}, 30_000)

	it("materializes exactly the vendor-stamped spans, column by column", async () => {
		const rows = await runJson(
			`SELECT OrgId, toString(Timestamp) AS Timestamp, TraceId, SessionId, VendorId, ServiceName,
			        DeploymentEnv, Model, AgentName, ToolName, SpanId, ParentSpanId, Duration,
			        IsError, IsLlmCall, IsToolCall, Tokens, Cost, ResponseId,
			        VendorVersion, InputTokens, CacheReadTokens, CacheWriteTokens, OutputTokens, ReasoningTokens,
			        ErrorType, StatusMessage, ToolDescription,
			        FailedToolCallResult, ErrorFingerprint != 0 AS HasErrorFingerprint
			 FROM ai_trace_index WHERE OrgId NOT IN (${quote(NETTING_ORG_ID)}, ${quote(WIDE_ORG_ID)}, ${quote(SESSION_RULE_ORG_ID)}) ORDER BY Timestamp ASC`,
		)

		/** The index row a seed span is expected to produce, by name — the
		 *  identity as stamped, and every 0025 column as the seed implies it. */
		const indexRow = (
			orgId: string,
			span: SeedSpan,
			expect: Partial<{
				DeploymentEnv: string
				Model: string
				AgentName: string
				ToolName: string
				IsError: number
				IsLlmCall: number
				IsToolCall: number
				Tokens: number
				Cost: number
				ResponseId: string
				/** The five 0031 buckets, in order — the disjoint split `Tokens` sums. */
				buckets: readonly [number, number, number, number, number]
				/** 0032: why the span failed, and what the tool documents itself as. */
				ErrorType: string
				ToolDescription: string
				FailedToolCallResult: string
			}> = {},
		) => {
			const { buckets = [0, 0, 0, 0, 0], ...columns } = expect
			const isError = columns.IsError ?? (span.status === "Error" ? 1 : 0)
			return {
				OrgId: orgId,
				Timestamp: chTimestamp(span.ms),
				TraceId: span.traceId,
				SessionId: span.attrs[MAPLE_AI_SESSION_ID_ATTR] ?? "",
				VendorId: span.attrs[MAPLE_AI_VENDOR_ID_ATTR] ?? "",
				ServiceName: span.service,
				DeploymentEnv: "",
				Model: "",
				AgentName: "",
				ToolName: "",
				SpanId: span.spanId,
				ParentSpanId: span.parentSpanId ?? "",
				Duration: 1_000_000,
				IsError: isError,
				IsLlmCall: 0,
				IsToolCall: 0,
				Tokens: 0,
				Cost: 0,
				ResponseId: "",
				VendorVersion: span.attrs[MAPLE_AI_VENDOR_VERSION_ATTR] ?? "",
				InputTokens: buckets[0],
				CacheReadTokens: buckets[1],
				CacheWriteTokens: buckets[2],
				OutputTokens: buckets[3],
				ReasoningTokens: buckets[4],
				ErrorType: "",
				StatusMessage: span.statusMessage ?? "",
				ToolDescription: "",
				FailedToolCallResult: "",
				...columns,
				// Every failed span belongs to a failure group, and no other does.
				HasErrorFingerprint: isError,
			}
		}

		// Every vendor-stamped span and nothing else: `AGENT_CHILD_SPAN` and
		// `PLAIN_SPAN` carry no `maple_ai.*` and must be absent, and the two rows
		// whose `SessionId` is '' are the reason the read side resolves a session
		// per TRACE rather than per span.
		assert.deepStrictEqual(rows, [
			indexRow(ORG_ID, EARLY_TURN_SPAN),
			// The roll-up the gateway stamped no usage on: whatever its
			// `gen_ai.usage.*` repeats, the row reports nothing.
			indexRow(ORG_ID, AGENT_TURN_SPAN, {
				DeploymentEnv: "production",
				AgentName: "slack-agent",
			}),
			// Every column below is the gateway's stamp, projected; the buckets sum
			// to `Tokens`.
			indexRow(ORG_ID, AGENT_CHAT_SPAN, {
				DeploymentEnv: "production",
				Model: "claude-sonnet-5-20260101",
				IsLlmCall: 1,
				Tokens: 150,
				Cost: 0.02,
				ResponseId: "gen-e2e-1",
				buckets: [60, 40, 0, 40, 10],
			}),
			// The gateway's observation of the same call: its own row, keyed by
			// the same response id, priced under its own cost key.
			indexRow(ORG_ID, MIRROR_CALL_SPAN, {
				Model: "claude-sonnet-5-20260101",
				IsLlmCall: 1,
				Tokens: 150,
				Cost: 0.03,
				ResponseId: "gen-e2e-1",
				buckets: [60, 40, 0, 40, 10],
			}),
			indexRow(ORG_ID, MIRROR_ATTEMPT_SPAN, {
				IsLlmCall: 1,
				ResponseId: "gen-e2e-1:attempt-0",
			}),
			indexRow(ORG_ID, AGENT_TOOL_SPAN, {
				DeploymentEnv: "production",
				ToolName: "search_traces",
				IsToolCall: 1,
				IsError: 1,
				// Migration 0032: the tool detail page's Errors table and header
				// read all three here rather than seeking the raw span.
				ErrorType: "TimeoutError",
				ToolDescription: "Search traces by attribute.",
			}),
			// "agent turn" by name, no model, no usage: an agent span, not a call.
			indexRow(ORG_ID, AGENT_SDK_SPAN),
			indexRow(ORG_ID, AGENT_TURN_2_SPAN, { AgentName: "critic-agent" }),
			// The deprecated environment spelling still resolves.
			indexRow(ORG_ID, SESSIONLESS_SPAN, {
				DeploymentEnv: "staging",
				Model: "gpt-5",
				IsLlmCall: 1,
				Tokens: 15,
				buckets: [6, 4, 0, 5, 0],
			}),
			indexRow(FOREIGN_ORG_ID, FOREIGN_SPAN),
			// The failure explained only in the call's result: carried, under the
			// type it named.
			indexRow(TOOL_FAILURE_ORG_ID, MISSING_KEY_0_SPAN, {
				ToolName: "submit_findings",
				IsToolCall: 1,
				IsError: 1,
				ErrorType: "tool_error",
				FailedToolCallResult: missingKeyResult(0),
			}),
			indexRow(TOOL_FAILURE_ORG_ID, MISSING_KEY_1_SPAN, {
				ToolName: "submit_findings",
				IsToolCall: 1,
				IsError: 1,
				ErrorType: "tool_error",
				FailedToolCallResult: missingKeyResult(1),
			}),
			// Failed by status, with no result to carry.
			indexRow(TOOL_FAILURE_ORG_ID, STATUS_ONLY_FAILURE_SPAN, {
				ToolName: "submit_findings",
				IsToolCall: 1,
			}),
			// A result, but no failure: nothing carried.
			indexRow(TOOL_FAILURE_ORG_ID, TOOL_SUCCESS_SPAN, { ToolName: "submit_findings", IsToolCall: 1 }),
		])
	})

	// The fingerprint off the real view, against the TypeScript mirror its
	// grouping is unit-tested with: each failure's hash is `cityHash64` of the
	// mirror's text, or the view's redaction chain and the mirror have drifted.
	it("fingerprints a failure by its tool call result, else by its status message", async () => {
		const rows = await runJson(
			`SELECT SpanId, toString(ErrorFingerprint) AS ErrorFingerprint
			 FROM ai_trace_index WHERE OrgId = ${quote(TOOL_FAILURE_ORG_ID)}`,
		)
		const fingerprint = (span: SeedSpan) =>
			Option.getOrUndefined(Arr.findFirst(rows, (row) => row.SpanId === span.spanId))?.ErrorFingerprint
		const hashOf = async (row: {
			readonly failedToolCallResult: string
			readonly statusMessage: string
		}) => {
			const [hashed] = await runJson(
				`SELECT toString(cityHash64(${quote(genAiErrorFingerprintText(row))})) AS hash`,
			)
			return hashed?.hash
		}

		// One missing key at two array indexes: one group, in the warehouse too.
		assert.strictEqual(fingerprint(MISSING_KEY_1_SPAN), fingerprint(MISSING_KEY_0_SPAN))
		assert.strictEqual(
			fingerprint(MISSING_KEY_0_SPAN),
			await hashOf({ failedToolCallResult: missingKeyResult(0), statusMessage: "" }),
		)
		// No result: the status message is the group.
		assert.strictEqual(
			fingerprint(STATUS_ONLY_FAILURE_SPAN),
			await hashOf({
				failedToolCallResult: "",
				statusMessage: STATUS_ONLY_FAILURE_SPAN.statusMessage ?? "",
			}),
		)
		assert.notStrictEqual(fingerprint(STATUS_ONLY_FAILURE_SPAN), fingerprint(MISSING_KEY_0_SPAN))
		assert.strictEqual(fingerprint(TOOL_SUCCESS_SPAN), "0")
	})

	// Both reads, wired the way the route and the client wire them: the page is
	// ranked and measured on the index over the caller's window, and its own
	// agent-span bounds are what the details fan-out is then run over. Running
	// the second with the first's real output is the only thing that proves the
	// bounds it reports are a window ClickHouse accepts back as a param — the
	// compiled SQL cannot say that.
	it("feeds the real compiled page and details queries end to end", async () => {
		const window = {
			orgId: ORG_ID,
			startTime: chDateTime(BASE_MS - HOUR_MS),
			endTime: chDateTime(BASE_MS + HOUR_MS),
		}
		const compiledPage = compileUnsafe(Integrations.aiSessionPageQuery(), window)
		// Decoded through the query's own row schema, exactly as `compiledQuery`
		// does in production — the raw JSON alone would not catch a wire shape
		// the schema refuses.
		const page = Effect.runSync(compiledPage.decodeRows(await runJson(compiledPage.sql)))

		// Newest session first: the sessionless agent trace files under its own
		// `trace:` key, the session-bearing one under the vendor's id, and the
		// plain trace and the foreign org's trace must not appear at all.
		assert.deepStrictEqual(
			Arr.map(page, (row) => row.sessionId),
			[`${MAPLE_AI_TRACE_SESSION_PREFIX}${SESSIONLESS_TRACE}`, SESSION_ID],
		)

		// The eve session's bounds span BOTH its traces: it starts on the first
		// trace's turn span and ends where the second trace's turn span ENDS (its
		// 1ms later), which is what makes the fan-out window a property of the
		// session rather than of one trace. Not `EARLY_TURN_SPAN`, which carries
		// the same session id three hours out and which the page never saw, so
		// it did not stretch the bounds.
		const eve = Option.getOrUndefined(Arr.findFirst(page, (row) => row.sessionId === SESSION_ID))
		assert.deepStrictEqual(
			[eve?.agentStart, eve?.agentEnd],
			[chTimestamp(BASE_MS), chTimestamp(BASE_MS + 30_001)],
		)
		// The row as the list renders it before its details: the framework that
		// ran the turn and ITS version — the session-bearing span's, not the SDK
		// span's `5` on the same trace — its three traces, its seven agent spans
		// (the plain child is not in the index), and the agent spans' services.
		assert.deepStrictEqual(
			[
				eve?.vendorId,
				eve?.vendorVersion,
				eve?.traceCount,
				eve?.spanCount,
				[...(eve?.serviceNames ?? [])].sort(),
			],
			["eve", "1", 3, 7, ["agent-service", "openrouter"]],
		)
		const sessionless = Option.getOrUndefined(Arr.findFirst(page, (row) => row.sessionId !== SESSION_ID))
		assert.deepStrictEqual(
			[
				sessionless?.vendorId,
				sessionless?.vendorVersion,
				sessionless?.traceCount,
				sessionless?.spanCount,
			],
			["vercel_ai_sdk", "", 1, 1],
		)
		// The buckets off the index, deepest reporter counted like the total and
		// one claim per response id: the turn span's roll-up of its chat call is
		// not added again, nor is the gateway's mirror of it. Each row sums to
		// its `totalTokens`.
		const buckets = (row: Integrations.AiSessionPageOutput) => [
			row.inputTokens,
			row.cacheReadTokens,
			row.cacheWriteTokens,
			row.outputTokens,
			row.reasoningTokens,
		]
		assert.deepStrictEqual(buckets(eve!), [60, 40, 0, 40, 10])
		assert.deepStrictEqual(buckets(sessionless!), [6, 4, 0, 5, 0])

		// The client's own derivation, character for character — string bounds
		// that sort as the instants do.
		const starts = Arr.map(page, (row) => row.agentStart)
		const ends = Arr.map(page, (row) => row.agentEnd)
		const fanOutStart = Arr.reduce(starts, starts[0] ?? "", (a, b) => (a < b ? a : b))
		const fanOutEnd = Arr.reduce(ends, ends[0] ?? "", (a, b) => (a < b ? b : a))
		// The upper bound lands on a fractional instant — the sessionless span's
		// end, its start plus 1ms — and the details read compares
		// `Timestamp <= '{fanOutEnd}'` against the DateTime64(9) column it came
		// from. Truncate the literal anywhere and the row that SET the bound falls
		// outside it — the sessionless session below is the canary.
		assert.strictEqual(fanOutStart, chTimestamp(BASE_MS))
		assert.strictEqual(fanOutEnd, chTimestamp(BASE_MS + 60_124))
		assert.ok(Str.endsWith(".124000000")(fanOutEnd))
		// `orgId`, the page's two bounds and one slice of their padded extent —
		// the details read takes no window param from the caller, so there is
		// nothing else to pass. Run as the route runs it: once per slice, then
		// folded; and once more over the whole padded extent as one read, which
		// the folded rows must equal — a slice boundary that dropped or
		// double-counted a span would show here and nowhere else.
		const details = Integrations.aiSessionDetailsQuery({
			sessionIds: Arr.map(page, (row) => row.sessionId),
		})
		const readDetails = async (slice: Integrations.AiSessionDetailsSlice) => {
			const compiled = compileUnsafe(details, { orgId: ORG_ID, fanOutStart, fanOutEnd, ...slice })
			return Effect.runSync(compiled.decodeRows(await runJson(compiled.sql)))
		}
		const slices = Integrations.aiSessionDetailsSlices(fanOutStart, fanOutEnd)
		const rows = Integrations.mergeAiSessionDetails(
			await Promise.all(Arr.map(slices, (slice) => readDetails(slice))),
		)
		const whole = await readDetails({
			spansStart: defined(slices[0]).spansStart,
			spansEnd: defined(slices.at(-1)).spansEnd,
		})
		const sorted = (list: ReadonlyArray<Integrations.AiSessionDetailsOutput>) =>
			Arr.map(
				[...list].sort((a, b) => Str.localeCompare(b.sessionId)(a.sessionId)),
				(row) => ({ ...row, serviceNames: [...row.serviceNames].sort() }),
			)
		assert.deepStrictEqual(sorted(rows), sorted(whole))

		// Merged by session id, as the client does — the same two sessions, now
		// with the facts the index cannot answer.
		const byId = new Map(Arr.map(rows, (row) => [row.sessionId, row]))
		assert.deepStrictEqual(
			Arr.map(
				Arr.flatMap(page, (row) => {
					const details = byId.get(row.sessionId)
					return details === undefined ? [] : [details]
				}),
				(row) => [row.sessionId, row.spanCount, [...row.serviceNames].sort()],
			),
			[
				// Survived the `<= fanOutEnd` boundary it defined.
				[`${MAPLE_AI_TRACE_SESSION_PREFIX}${SESSIONLESS_TRACE}`, 1, ["agent-service"]],
				// Three traces merged, eight spans: the seven agent spans the page
				// counted plus the plain child that is not in the index at all — and
				// with it the service the agent spans never touched. `EARLY_TURN_SPAN`
				// is not among them.
				[SESSION_ID, 8, ["agent-service", "openrouter", "web-service"]],
			],
		)
		// The true extent: the plain child leads the first agent span by 50ms.
		assert.strictEqual(byId.get(SESSION_ID)?.startTime, chTimestamp(BASE_MS - 50))
		assert.strictEqual(byId.get(SESSION_ID)?.durationMs, 30_051)
	})

	const WINDOW = {
		orgId: ORG_ID,
		startTime: chDateTime(BASE_MS - HOUR_MS),
		endTime: chDateTime(BASE_MS + HOUR_MS),
	}
	const TRACE_SESSION_ID = `${MAPLE_AI_TRACE_SESSION_PREFIX}${SESSIONLESS_TRACE}`

	/** The real compiled page query, decoded through its own row schema. */
	const rankPage = async (opts: AiSessionPageOpts = {}) => {
		const compiled = compileUnsafe(Integrations.aiSessionPageQuery(opts), WINDOW)
		return Effect.runSync(compiled.decodeRows(await runJson(compiled.sql)))
	}

	it("measures each session off the index the way the detail page does", async () => {
		const [sessionless, session] = await rankPage()
		assert.isDefined(sessionless)
		assert.isDefined(session)

		// The gateway's model call: a legacy-scope `doGenerate` with no
		// operation name.
		assert.deepStrictEqual(
			[sessionless.models, sessionless.agentNames, sessionless.llmCalls, sessionless.toolCalls],
			[["gpt-5"], [], 1, 0],
		)
		assert.strictEqual(sessionless.totalTokens, 15)
		assert.strictEqual(sessionless.cost, 0)
		assert.strictEqual(sessionless.errorAgentSpans, 1)
		// The one failed span is a model call: a turn failure, not a tool's.
		assert.deepStrictEqual([sessionless.toolErrors, sessionless.turnErrors], [0, 1])
		// One span of 1ms: the extent is its own duration.
		assert.strictEqual(sessionless.agentDurationMs, 1)

		// The roll-up: the turn span reported the chat call's 150 tokens and
		// $0.02 again; the deepest reporter is counted once. The gateway's mirror
		// trace observed the same call under the same response id, so it is the
		// same call — one, not two, its 150 tokens once, and its $0.03 as the
		// larger claim over the app's $0.02; its provider attempt, a model span
		// under a reporting parent, is not a call. The lambdas are raw SQL the
		// builder cannot type-check, so this is where they are proven.
		assert.deepStrictEqual(
			[session.models, [...session.agentNames].sort(), session.llmCalls, session.toolCalls],
			[["claude-sonnet-5-20260101"], ["critic-agent", "slack-agent"], 1, 1],
		)
		// The name the row goes by. `agentNames` is a set, and `critic-agent` sorts
		// first in it; the session's earliest NAMED span is the `slack-agent` turn,
		// on the other trace, 30 seconds before it. Taking the heading off the set
		// titled a multi-agent session differently in the list and on its own page.
		assert.strictEqual(session.firstAgentName, "slack-agent")
		// A session that named no agent leaves it blank rather than falling back to
		// a span with no name — the sentinel keeps unnamed spans out of the argMin.
		assert.strictEqual(sessionless.firstAgentName, "")
		assert.strictEqual(session.totalTokens, 150)
		assert.strictEqual(session.cost, 0.03)
		assert.strictEqual(session.errorAgentSpans, 1)
		// The failed tool span under an `Ok` turn: one tool error, and no turn
		// error echoed off it. The failure lambda is raw SQL too.
		assert.deepStrictEqual([session.toolErrors, session.turnErrors], [1, 0])
		// From the first turn span to the end of the second trace's turn span.
		assert.strictEqual(session.agentDurationMs, 30_001)
	})

	it("applies each counted filter per trace, and each session filter on the ranked row", async () => {
		const ids = async (opts: AiSessionPageOpts) => Arr.map(await rankPage(opts), (row) => row.sessionId)

		assert.deepStrictEqual(await ids({ models: ["gpt-5"] }), [TRACE_SESSION_ID])
		assert.deepStrictEqual(await ids({ toolNames: ["search_traces"] }), [SESSION_ID])
		assert.deepStrictEqual(await ids({ agentNames: ["slack-agent"] }), [SESSION_ID])
		assert.deepStrictEqual(await ids({ deploymentEnvs: ["production"] }), [SESSION_ID])
		assert.deepStrictEqual(await ids({ deploymentEnvs: ["staging"] }), [TRACE_SESSION_ID])
		// Dimensions that live on DIFFERENT spans of one trace combine: the model
		// is on the chat span, the tool on the tool span, the session id on the
		// turn span. A row-level AND would return nothing for any of these.
		assert.deepStrictEqual(
			await ids({
				models: ["claude-sonnet-5-20260101"],
				toolNames: ["search_traces"],
				agentNames: ["slack-agent"],
			}),
			[SESSION_ID],
		)
		assert.deepStrictEqual(await ids({ search: SESSION_ID, toolNames: ["search_traces"] }), [SESSION_ID])
		assert.deepStrictEqual(await ids({ models: ["gpt-5"], toolNames: ["search_traces"] }), [])
		// A pasted trace id, with the prefix and ellipsis the list row shows. The
		// seeds share all but their last character, so a prefix that stops short
		// of it matches every trace — which is the prefix rule working.
		assert.deepStrictEqual(await ids({ search: `trace:${SESSIONLESS_TRACE}…` }), [TRACE_SESSION_ID])
		assert.deepStrictEqual(await ids({ search: Str.slice(0, 30)(SESSIONLESS_TRACE) }), [
			TRACE_SESSION_ID,
			SESSION_ID,
		])
		assert.deepStrictEqual(await ids({ excludeTraceSessions: true }), [SESSION_ID])
		assert.deepStrictEqual(await ids({ hasErrors: true }), [TRACE_SESSION_ID, SESSION_ID])
		assert.deepStrictEqual(await ids({ tokensMin: 100 }), [SESSION_ID])
		assert.deepStrictEqual(await ids({ tokensMax: 100 }), [TRACE_SESSION_ID])
		assert.deepStrictEqual(await ids({ costMin: 0.01 }), [SESSION_ID])
		assert.deepStrictEqual(await ids({ toolCallsMin: 1 }), [SESSION_ID])
		assert.deepStrictEqual(await ids({ llmCallsMin: 1 }), [TRACE_SESSION_ID, SESSION_ID])
		assert.deepStrictEqual(await ids({ durationMinMs: 10_000 }), [SESSION_ID])
		assert.deepStrictEqual(await ids({ sortBy: "totalTokens", sortDir: "asc" }), [
			TRACE_SESSION_ID,
			SESSION_ID,
		])
		assert.deepStrictEqual(await ids({ sortBy: "cost", sortDir: "desc" }), [SESSION_ID, TRACE_SESSION_ID])
		assert.deepStrictEqual(await ids({ sortBy: "startTime", sortDir: "asc" }), [
			SESSION_ID,
			TRACE_SESSION_ID,
		])
	})

	// The netting lambdas are raw SQL the builder cannot type-check, and the
	// unit tests compare their text; this is where their numbers are proven.
	it("nets usage past spans that reported nothing, and a failed request is one call", async () => {
		const compiled = compileUnsafe(Integrations.aiSessionPageQuery(), {
			...WINDOW,
			orgId: NETTING_ORG_ID,
		})
		const rows = Effect.runSync(compiled.decodeRows(await runJson(compiled.sql)))
		const measures = (sessionId: string) => {
			const row = Option.getOrUndefined(
				Arr.findFirst(rows, (candidate) => candidate.sessionId === sessionId),
			)
			return [row?.llmCalls, row?.totalTokens, row?.inputTokens, row?.outputTokens]
		}

		assert.deepStrictEqual(measures(NETTING_SESSION_ID), [2, 595, 473, 122])
		assert.deepStrictEqual(
			measures(`${MAPLE_AI_TRACE_SESSION_PREFIX}${FAILED_GATEWAY_TRACE}`),
			[1, 0, 0, 0],
		)
	})

	it("reads a ranked page to the same rows as the one read that ranks and nets together", async () => {
		// The list's two reads: which sessions, over the window; then their rows,
		// over the extent of the ranked sessions alone.
		// The second window ends inside the second Strands turn, after its
		// event-loop span started and before that span ended: the chat beneath
		// it starts past the window, and no read may count it.
		const windows = [WINDOW, { ...WINDOW, endTime: chDateTime(BASE_MS + 410_001) }]
		for (const [orgId, bounds] of Arr.flatMap([ORG_ID, NETTING_ORG_ID], (org) =>
			Arr.map(windows, (window) => [org, window] as const),
		)) {
			for (const opts of [
				{},
				{ limit: 1 },
				{ limit: 1, offset: 1 },
				{ sortBy: "durationMs" },
			] as const) {
				const window = { ...bounds, orgId }
				const whole = compileUnsafe(Integrations.aiSessionPageQuery(opts), window)
				const rank = compileUnsafe(Integrations.aiSessionRankQuery(opts), window)
				const ranked = Effect.runSync(rank.decodeRows(await runJson(rank.sql)))
				if (ranked.length === 0) {
					assert.deepStrictEqual(await runJson(whole.sql), [])
					continue
				}
				const rows = compileUnsafe(
					Integrations.aiSessionPageQuery({
						...opts,
						sessionIds: Arr.map(ranked, (row) => row.sessionId),
					}),
					{
						orgId,
						fanOutStart: defined(Arr.map(ranked, (row) => row.agentStart).sort()[0]),
						fanOutEnd: defined(
							Arr.map(ranked, (row) => row.agentEnd)
								.sort()
								.at(-1),
						),
						endTime: window.endTime,
					},
				)
				// Sets come back in no order; everything else must match as it is.
				const comparable = (page: ReadonlyArray<Record<string, unknown>>) =>
					Arr.map(page, (row) =>
						Rec.fromEntries(
							Arr.map(Rec.toEntries(row), ([key, value]): readonly [string, unknown] => [
								key,
								Arr.isArray(value) ? [...value].sort() : value,
							]),
						),
					)
				assert.deepStrictEqual(
					comparable(await runJson(rows.sql)),
					comparable(await runJson(whole.sql)),
				)
			}
		}
	})

	it("nets a trace of many model calls inside a fraction of the list read's memory", async () => {
		const compiled = compileUnsafe(Integrations.aiSessionPageQuery(), { ...WINDOW, orgId: WIDE_ORG_ID })
		const rows = Effect.runSync(
			compiled.decodeRows(await runJson(compiled.sql, { max_memory_usage: "100000000" })),
		)

		assert.deepStrictEqual(
			Arr.map(rows, (row) => [row.sessionId, row.llmCalls, row.totalTokens]),
			[[`${MAPLE_AI_TRACE_SESSION_PREFIX}${WIDE_TRACE}`, WIDE_TRACE_CALLS, WIDE_TRACE_CALLS * 12]],
		)
	})

	it("files a sessionless trace with no model call, tool call or named agent under no session", async () => {
		const sessionRule = { ...WINDOW, orgId: SESSION_RULE_ORG_ID }
		const page = compileUnsafe(Integrations.aiSessionPageQuery(), sessionRule)
		const rows = Effect.runSync(page.decodeRows(await runJson(page.sql)))
		// The advisor's trace is gone; the LangGraph trace stays on its named agent,
		// and the tool server's trace on its one tool call.
		assert.deepStrictEqual(
			Arr.map(rows, (row) => [row.sessionId, row.toolCalls]),
			[
				[`${MAPLE_AI_TRACE_SESSION_PREFIX}${TOOL_ONLY_TRACE}`, 1],
				[`${MAPLE_AI_TRACE_SESSION_PREFIX}${LANGGRAPH_TRACE}`, 2],
			],
		)

		const facets = compileUnsafe(Integrations.aiSessionFacetsQuery(), sessionRule)
		const vendors = Arr.map(
			Arr.filter(
				Effect.runSync(facets.decodeRows(await runJson(facets.sql))),
				(row) => row.facetType === "vendor",
			),
			(row) => [row.name, row.count],
		).sort()
		assert.deepStrictEqual(vendors, [
			["langchain", 1],
			["unknown:genai", 1],
			["vercel_ai_sdk", 1],
		])
	})

	it("distributes the sessions over each range the way the page measures them", async () => {
		const compiled = compileUnsafe(Integrations.aiSessionDistributionsQuery(), WINDOW)
		const rows = Effect.runSync(compiled.decodeRows(await runJson(compiled.sql)))
		const distribution = (measure: Integrations.AiSessionDistributionMeasure) => {
			const row = Arr.findFirst(rows, (candidate) => candidate.measure === measure)
			return Option.isNone(row)
				? undefined
				: Arr.map(
						Rec.toEntries(row.value.buckets),
						([floor, count]) => [Number(floor), count] as const,
					).sort(([a], [b]) => a - b)
		}

		// The page's figures (see "measures each session off the index"), bucketed:
		// the sessionless trace's 1ms clamps into the first second, the eve
		// session's 30.001s falls in the half-octave from 2^4.5 s.
		assert.deepStrictEqual(distribution("durationMs"), [
			[1000, 1],
			[2 ** 4.5 * 1000, 1],
		])
		// Netted, not summed: 150 tokens and one call for the eve session, whose
		// roll-up and gateway mirror would otherwise read 300 and 450, and two.
		assert.deepStrictEqual(distribution("totalTokens"), [
			[8, 1],
			[128, 1],
		])
		assert.deepStrictEqual(distribution("llmCalls"), [[1, 2]])
		// Zeros have no bucket: the sessionless trace reported no cost and ran no tool.
		assert.deepStrictEqual(distribution("cost"), [[2 ** -5.5, 1]])
		assert.deepStrictEqual(distribution("toolCalls"), [[1, 1]])
		const tokens = Option.getOrUndefined(Arr.findFirst(rows, (row) => row.measure === "totalTokens"))
		assert.ok(tokens !== undefined && tokens.p50 >= 15 && tokens.p95 <= 150)
	})

	it("counts the facets the filters select", async () => {
		const compiled = compileUnsafe(Integrations.aiSessionFacetsQuery(), WINDOW)
		const rows = Effect.runSync(compiled.decodeRows(await runJson(compiled.sql)))
		const facet = (facetType: string) =>
			Arr.map(
				Arr.filter(rows, (row) => row.facetType === facetType),
				(row) => [row.name, row.count],
			).sort()

		assert.deepStrictEqual(facet("environment"), [
			["production", 1],
			["staging", 1],
		])
		assert.deepStrictEqual(facet("model"), [
			["claude-sonnet-5-20260101", 1],
			["gpt-5", 1],
		])
		assert.deepStrictEqual(facet("agent"), [
			["critic-agent", 1],
			["slack-agent", 1],
		])
		assert.deepStrictEqual(facet("tool"), [["search_traces", 1]])
		// Any-span counts: the eve session carries eve, the SDK span's vendor and
		// the gateway mirror's, and the mirror's service — each counted once for
		// the session, the model above included, although two of its traces name
		// it. The trace key is resolved over every span of a trace, not the ones
		// carrying the value.
		assert.deepStrictEqual(facet("vendor"), [
			["eve", 1],
			["openrouter", 1],
			["vercel_ai_sdk", 2],
		])
		assert.deepStrictEqual(facet("service"), [
			["agent-service", 2],
			["openrouter", 1],
		])
	})
})
