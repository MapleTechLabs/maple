// A synthetic agent session for `/lab/agent-session`.
//
// Built to exercise the shapes the views have to survive rather than to look
// tidy: fourteen turns so the Overview's digest elides its middle, idle gaps of
// wildly different lengths, two models, five tools, per-call usage and cost, a
// sub-agent handoff, and a final turn that dies on a context-window error
// reported at two levels — the roll-up the counting rules exist for. Seven more
// turns after those carry what the Transcript view needs and the fourteen do
// not produce (see `buildTranscriptTurns`) — the last three a dispatched
// fan-out that overlaps in time and so lands as concurrent CHAPTERS.

import type { AiSessionGenAiValues, AiSessionSpan } from "@maple/domain/http/ai-sessions"
import { Number as Num, Schema, Array as Arr, Record as Rec, String as Str, Option } from "effect"

import { spanStartMs } from "./session-turns"
import { agentSpan, llmSpan, T0, toolSpan, userMessages } from "./span-test-support"

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))

const SECOND = 1000
const MINUTE = Num.multiply(60, SECOND)

interface TurnPlan {
	readonly prompt: string
	/** Milliseconds of nothing before this turn — the human reading the answer. */
	readonly idleBeforeMs: number
	readonly model: string
	readonly llmCalls: number
	readonly tools: readonly string[]
	readonly agent?: string
}

const TURNS: readonly TurnPlan[] = [
	{
		prompt: "fix the webhook retry backoff — duplicate charges on Stripe retries",
		idleBeforeMs: 0,
		model: "claude-opus-5",
		llmCalls: 2,
		tools: ["read_file", "grep_repo", "run_tests"],
	},
	{
		prompt: "the jitter looks wrong, check the spec again",
		idleBeforeMs: Num.multiply(90, SECOND),
		model: "claude-opus-5",
		llmCalls: 2,
		tools: ["read_file"],
	},
	{
		prompt: "run the integration suite against the staging webhook",
		idleBeforeMs: Num.multiply(3, MINUTE),
		model: "claude-haiku-4-5",
		llmCalls: 1,
		tools: ["run_tests", "run_tests", "read_file", "grep_repo"],
	},
	{
		prompt: "why is the backoff still 30s? read the config",
		idleBeforeMs: Num.multiply(40, SECOND),
		model: "claude-opus-5",
		llmCalls: 1,
		tools: ["read_file", "read_file"],
	},
	{
		prompt: "add a regression test for the duplicate-charge case",
		idleBeforeMs: Num.multiply(25, SECOND),
		model: "claude-opus-5",
		llmCalls: 3,
		tools: ["write_file", "run_tests", "run_tests"],
	},
	{
		prompt: "now do the same for the refund path",
		idleBeforeMs: Num.multiply(2, MINUTE),
		model: "claude-opus-5",
		llmCalls: 2,
		tools: ["write_file", "git_diff"],
	},
	{
		prompt: "the diff has a stray console.log",
		idleBeforeMs: Num.multiply(35, SECOND),
		model: "claude-haiku-4-5",
		llmCalls: 1,
		tools: ["read_file", "write_file"],
	},
	{
		prompt: "rebase onto main and re-run",
		idleBeforeMs: Num.multiply(70, SECOND),
		model: "claude-opus-5",
		llmCalls: 2,
		tools: ["git_diff", "run_tests"],
	},
	{
		prompt: "still failing on the idempotency key test",
		idleBeforeMs: Num.multiply(45, SECOND),
		model: "claude-opus-5",
		llmCalls: 2,
		tools: ["read_file", "grep_repo", "run_tests"],
	},
	{
		prompt: "print the key we generate for a retried charge",
		idleBeforeMs: Num.multiply(30, SECOND),
		model: "claude-opus-5",
		llmCalls: 1,
		tools: ["read_file"],
	},
	{
		prompt: "that key is derived from the attempt number — it shouldn't be",
		idleBeforeMs: Num.multiply(55, SECOND),
		model: "claude-opus-5",
		llmCalls: 2,
		tools: ["write_file", "run_tests"],
	},
	{
		prompt: "good. now check nothing else derives keys that way",
		idleBeforeMs: Num.multiply(80, SECOND),
		model: "claude-opus-5",
		llmCalls: 1,
		tools: ["grep_repo", "grep_repo"],
	},
	{
		prompt: "write it up in the PR description",
		idleBeforeMs: Num.multiply(50, SECOND),
		model: "claude-haiku-4-5",
		llmCalls: 1,
		tools: ["git_diff"],
	},
	{
		prompt: "just run the whole suite",
		idleBeforeMs: Num.sum(Num.multiply(4, MINUTE), Num.multiply(8, SECOND)),
		model: "claude-opus-5",
		llmCalls: 3,
		tools: ["run_tests", "run_tests"],
		agent: "test-runner",
	},
]

const CONTEXT_ERROR = "prompt is too long: 214832 tokens > 200000 maximum"

/** A turn's closing reply, in markdown — the transcript renders assistant text
 *  through the markdown pipeline, so the lab has to show it some. */
const CLOSING_REPLY = Arr.join(
	[
		"The backoff is fixed at 30s with **no jitter** — that window is exactly where the duplicate charges land. Two changes:",
		"",
		"1. Exponential backoff with full jitter",
		"2. An idempotency key on the charge call itself",
		"",
		"```ts",
		"const delay = Math.random() * Math.min(cap, base * 2 ** attempt)",
		"```",
		"",
		"The `webhooks` suite passes with the regression test included.",
	],
	"\n",
)

/**
 * One model call's attributes: usage that grows with the conversation the way a
 * real context window does, plus the things only some calls carry — the
 * failure, the prompt (captured once per turn, on its opening call), and the
 * response the call produced, with a `tool_call` part when a tool follows it.
 */
function callAttributes(input: {
	turnIndex: number
	callIndex: number
	failed: boolean
	prompt: string | undefined
	/** Tool this call dispatches, as a `tool_call` part of its output message. */
	tool: string | undefined
}) {
	const history = Num.sum(
		Num.sum(6_000, Num.multiply(input.turnIndex, 14_000)),
		Num.multiply(input.callIndex, 2_500),
	)
	const cacheRead = Num.round(Num.multiply(history, 0.86), 0)
	const cacheWrite = input.callIndex === 0 ? 7_000 : 0
	const reasoning = Num.remainder(input.turnIndex, 3) === 0 ? 480 : 0
	return {
		usageCacheReadInputTokens: cacheRead,
		usageCacheCreationInputTokens: cacheWrite,
		mapleInputTokens: Num.ReducerMax.combine(
			0,
			Num.subtract(Num.subtract(history, cacheRead), cacheWrite),
		),
		mapleCacheReadTokens: cacheRead,
		mapleCacheWriteTokens: cacheWrite,
		mapleOutputTokens: Num.subtract(Num.sum(900, Num.multiply(input.callIndex, 220)), reasoning),
		mapleReasoningTokens: reasoning,
		mapleCost: Num.sum(
			Num.sum(0.11, Num.multiply(input.turnIndex, 0.02)),
			Num.multiply(input.callIndex, 0.04),
		),
		...(input.failed ? { errorType: "context_length_exceeded" } : undefined),
		...Option.match(Option.fromUndefinedOr(input.prompt), {
			onNone: () => undefined,
			onSome: (prompt) => ({ inputMessages: userMessages(prompt) }),
		}),
		...(input.failed
			? undefined
			: {
					outputMessages: [
						{
							role: "assistant",
							parts: [
								{
									type: "text",
									// The closing call answers in markdown; the ones that go on
									// to dispatch a tool stay one plain sentence.
									content:
										input.tool === undefined
											? CLOSING_REPLY
											: "I'll read the retry handler before changing anything — the fixed delay is only half the story, the idempotency key is what decides whether a duplicate delivery is charged twice.",
								},
								...(input.tool === undefined
									? []
									: [
											{
												type: "tool_call",
												id: `toolu_${input.turnIndex}_${input.callIndex}`,
												name: input.tool,
												arguments: toolArguments(input.tool),
											},
										]),
							],
						},
					],
					responseFinishReasons: input.tool === undefined ? ["stop"] : ["tool_use"],
				}),
	} satisfies AiSessionGenAiValues
}

/** Arguments shaped like the tool would really take, so the expansion's
 *  payload cards render something worth eyeballing. */
function toolArguments(tool: string): Record<string, unknown> {
	switch (tool) {
		case "read_file":
			return { path: "src/webhooks/retry.ts", start_line: 1, end_line: 120 }
		case "grep_repo":
			return { pattern: "backoff", glob: "src/**/*.ts" }
		case "write_file":
			return { path: "src/webhooks/retry.ts", content: "…" }
		case "run_tests":
			return { suite: "webhooks", watch: false }
		case "git_diff":
			return { base: "main" }
		default:
			return { tool }
	}
}

/** `gen_ai.tool.description`, on the tools that stamp one — the Overview's
 *  Tools rail discloses it. run_sql and friends deliberately carry none, so
 *  the rail also shows the plain, undisclosable row. */
function toolDescription(tool: string): string | undefined {
	switch (tool) {
		case "read_file":
			return "Read a file from the repository. Returns up to 2000 lines from the given offset."
		case "grep_repo":
			return "Search file contents with a regular expression, scoped by a glob."
		case "run_tests":
			return "Run a test suite and report per-test pass/fail with captured output for failures."
		case "write_file":
			return "Write a file to the repository, overwriting whatever is there."
		default:
			return undefined
	}
}

function toolResult(tool: string): string | undefined {
	switch (tool) {
		case "read_file":
			return "export const RETRY_DELAY_MS = 30_000 // fixed, no jitter\n…120 lines…"
		case "grep_repo":
			return "41 matches in 12 files"
		case "write_file":
			return "wrote 132 lines"
		case "run_tests":
			return "412 passed · 0 failed"
		case "git_diff":
			return "2 files changed, +31 −14"
		default:
			return undefined
	}
}

/** The gateway stamps a vendor on every AI span, so the fixture carries one too
 *  — it is what puts a framework mark beside the label in the header and rows. */
const VENDOR_ID = "claude_agent_sdk"

export function buildAgentSessionFixture(): readonly AiSessionSpan[] {
	const base = buildBaseTurns()
	const baseEndMs = Num.subtract(
		Num.ReducerMax.combineAll(Arr.map(base, (span) => Num.sum(spanStartMs(span), span.durationMs))),
		T0,
	)
	return Arr.map(
		[...base, ...buildTranscriptTurns(Num.sum(baseEndMs, Num.multiply(2, MINUTE)))].sort((a, b) =>
			Num.subtract(spanStartMs(a), spanStartMs(b)),
		),
		(span) => ({ ...span, vendorId: VENDOR_ID }),
	)
}

/**
 * The same session with every captured-content attribute stripped — the COMMON
 * case in production, where message capture is opt-in and off. The transcript
 * has to stay readable as pure structure, so the lab can switch to it.
 */
export function buildCaptureOffFixture(): readonly AiSessionSpan[] {
	// Keys are REMOVED, not set to `undefined`: an emitter that never captured
	// content has no such attribute, and a present-but-undefined key is a shape
	// the wire cannot produce — the fixture has to be the real absence.
	return Arr.map(buildAgentSessionFixture(), (span) => {
		const genAi: Readonly<Record<string, unknown>> = span.genAi
		return {
			...span,
			genAi: Rec.fromEntries(
				Arr.filter(Rec.toEntries(genAi), ([key]) => !CAPTURED_CONTENT_KEYS.has(key)),
			),
		}
	})
}

/**
 * The same session with nothing going wrong: every error status cleared, the
 * gateway's rate-limited retries dropped, the failed tool results replaced by
 * ordinary ones. It is what a clean Overview looks like — the passed list
 * open, every row carrying a fact — which no fixture with a failure can show.
 */
export function buildCleanFixture(): readonly AiSessionSpan[] {
	return Arr.map(
		Arr.filter(buildAgentSessionFixture(), (span) => span.genAi.errorType !== "rate_limit"),
		(span) => {
			const { errorType: _errorType, mapleError: _mapleError, ...genAi } = span.genAi
			const failedTool = span.genAi.errorType === "tool_error"
			return {
				...span,
				statusCode: "Unset",
				statusMessage: "",
				genAi: failedTool
					? { ...genAi, toolCallResult: toolResult(span.genAi.toolName ?? "") }
					: genAi,
			}
		},
	)
}

const CAPTURED_CONTENT_KEYS = new Set([
	"systemInstructions",
	"inputMessages",
	"outputMessages",
	"toolCallArguments",
	"toolCallResult",
])

function buildBaseTurns(): readonly AiSessionSpan[] {
	const spans: AiSessionSpan[] = []
	let cursor = 0

	Arr.forEach(TURNS, (plan, index) => {
		cursor = Num.sum(cursor, plan.idleBeforeMs)
		const failing = index === Num.decrement(TURNS.length)
		const turnStart = cursor
		const agentId = `agent-${index}`
		let offset = 0

		for (let call = 0; call < plan.llmCalls; call = Num.increment(call)) {
			const failedCall = failing && call === Num.decrement(plan.llmCalls)
			spans.push(
				llmSpan({
					spanId: `${agentId}-llm-${call}`,
					parentSpanId: agentId,
					traceId: `trace-${index}`,
					startMs: Num.sum(turnStart, offset),
					durationMs: Num.sum(Num.multiply(4, SECOND), Num.multiply(call, SECOND)),
					spanName: `chat ${plan.model}`,
					model: plan.model,
					ttftSeconds: Num.sum(0.9, Num.multiply(call, 0.2)),
					statusCode: failedCall ? "Error" : undefined,
					statusMessage: failedCall ? CONTEXT_ERROR : undefined,
					genAi: callAttributes({
						turnIndex: index,
						callIndex: call,
						failed: failedCall,
						// Only the opening call of a turn carries it, exactly as a
						// framework that captures messages once per turn emits them.
						prompt: call === 0 ? plan.prompt : undefined,
						tool: plan.tools[call],
					}),
				}),
			)
			offset = Num.sum(offset, Num.sum(Num.multiply(5, SECOND), Num.multiply(call, SECOND)))

			const tool = plan.tools[call]
			if (tool !== undefined) {
				const failedTool = failing && tool === "run_tests" && call === 0
				const callResult = failedTool ? "exit 1 · 2 failing" : toolResult(tool)
				const description = toolDescription(tool)
				spans.push(
					toolSpan({
						spanId: `${agentId}-tool-${call}`,
						parentSpanId: agentId,
						traceId: `trace-${index}`,
						startMs: Num.sum(turnStart, offset),
						durationMs: tool === "run_tests" ? Num.multiply(9, SECOND) : Num.multiply(2, SECOND),
						toolName: tool,
						statusCode: failedTool ? "Error" : undefined,
						statusMessage: failedTool ? "exit 1" : undefined,
						genAi: {
							toolCallId: `toolu_${index}_${call}`,
							toolCallArguments: toolArguments(tool),
							...Option.match(Option.fromUndefinedOr(callResult), {
								onNone: () => undefined,
								onSome: (callResult) => ({ toolCallResult: callResult }),
							}),
							...Option.match(Option.fromUndefinedOr(description), {
								onNone: () => undefined,
								onSome: (description) => ({ toolDescription: description }),
							}),
							...(failedTool ? { errorType: "tool_error" } : undefined),
						},
					}),
				)
				offset = Num.sum(offset, Num.sum(Num.multiply(tool === "run_tests" ? 9 : 2, SECOND), SECOND))
			}
		}

		// Tools past the calls that triggered them, so a turn can run more tools
		// than model calls.
		Arr.forEach(plan.tools.slice(plan.llmCalls), (tool, extra) => {
			spans.push(
				toolSpan({
					spanId: `${agentId}-tool-extra-${extra}`,
					parentSpanId: agentId,
					traceId: `trace-${index}`,
					startMs: Num.sum(turnStart, offset),
					durationMs: tool === "run_tests" ? Num.multiply(7, SECOND) : Num.multiply(2, SECOND),
					toolName: tool,
				}),
			)
			offset = Num.sum(offset, Num.sum(Num.multiply(tool === "run_tests" ? 7 : 2, SECOND), SECOND))
		})

		// The agent span last so it can span everything under it; the list is
		// re-sorted by start time on the way out.
		spans.push(
			agentSpan({
				spanId: agentId,
				traceId: `trace-${index}`,
				startMs: turnStart,
				durationMs: offset,
				agentName: plan.agent ?? "billing-agent",
				statusCode: failing ? "Error" : undefined,
				statusMessage: failing ? CONTEXT_ERROR : undefined,
				genAi: failing ? { errorType: "context_length_exceeded" } : undefined,
			}),
		)

		// One rate-limited retry in the failing turn, so the verdict has earlier
		// failures to count in the same turn.
		if (failing) {
			for (const retry of [0, 1]) {
				spans.push(
					llmSpan({
						spanId: `${agentId}-retry-${retry}`,
						parentSpanId: agentId,
						traceId: `trace-${index}`,
						startMs: Num.sum(
							Num.sum(turnStart, Num.multiply(2, SECOND)),
							Num.multiply(retry, SECOND),
						),
						durationMs: 400,
						spanName: `chat ${plan.model}`,
						model: plan.model,
						statusCode: "Error",
						statusMessage: "429 Too Many Requests",
						genAi: { errorType: "rate_limit" },
					}),
				)
			}
		}

		cursor = Num.sum(turnStart, offset)
	})

	return spans
}

// Three turns the Transcript view exists for, and which the fourteen above do
// not produce: a fan-out into two lanes that genuinely overlap, a sub-agent
// invoked through a `task` tool, reasoning parts in all their spellings, a
// result the emitter truncated, a result nothing ever captured, one echoed back
// through a later call's history, a turn with no captured content at all, a
// turn whose capture changes emitter mid-way, and a compaction.

// Markdown on purpose: system prompts are usually authored as it, and the
// transcript's expanded System block renders them through the markdown pipeline.
const INVESTIGATION_SYSTEM = Arr.join(
	[
		"You are the **Maple investigation planner**. You have read-only access to this org's traces, logs and metrics.",
		"",
		"## Rules",
		"",
		"- Prefer evidence from spans over inference from code.",
		"- Never state a cause you cannot point at a query for.",
		"- Quote span attributes verbatim, e.g. `db.query.fingerprint`.",
	],
	"\n",
)

const INVESTIGATION_PROMPT =
	"p95 checkout latency tripled after the 14:20 deploy — find what changed. Don't guess from the deploy diff, read the traces."

/** A wide result: the transcript has to clamp it and offer the whole thing. */
function p95Rows(): string {
	const header = "t                     p95_ms    calls"
	const rows = Array.from({ length: 62 }, (_, index) => {
		const minute = Str.padStart(2, "0")(String(Num.remainder(index, 60)))
		const p95 = index < 20 ? Num.sum(410, Num.multiply(index, 2)) : Num.sum(1180, Num.multiply(index, 3))
		return `2026-08-25 14:${minute}:00${Str.padStart(11)(p95.toFixed(1))}${Str.padStart(9)(String(Num.sum(18_000, Num.multiply(index, 7))))}`
	})
	return Arr.join([header, ...rows], "\n")
}

/** `{ truncated, prefix }` — the emitter cut this off at 8 KB, not Maple. */
const TRUNCATED_STATEMENT_RESULT = {
	truncated: true,
	prefix: Arr.join(
		[
			"stmt                                              calls    p95_ms",
			"SELECT … FROM carts WHERE session_id = ?          18420     903.4",
			"SELECT … FROM inventory_holds WHERE sku IN (?)     9330     441.1",
			"UPDATE carts SET updated_at = ? WHERE id = ?      18402      12.7",
		],
		"\n",
	),
}

/** The gateway's buckets for a call that reported `input` prompt tokens, 80% of
 *  them read from cache, and `output` completion tokens including `reasoning`. */
function usage(input: number, output: number, cost: number, reasoning = 0) {
	const cacheRead = Num.round(Num.multiply(input, 0.8), 0)
	return {
		usageCacheReadInputTokens: cacheRead,
		mapleInputTokens: Num.subtract(input, cacheRead),
		mapleCacheReadTokens: cacheRead,
		mapleOutputTokens: Num.subtract(output, reasoning),
		mapleReasoningTokens: reasoning,
		mapleCost: cost,
	} satisfies AiSessionGenAiValues
}

function assistantText(content: string) {
	return [{ role: "assistant", parts: [{ type: "text", content }] }]
}

function buildTranscriptTurns(startMs: number): readonly AiSessionSpan[] {
	return [
		...richTurn(startMs),
		...captureOffTurn(Num.sum(startMs, Num.multiply(3, MINUTE))),
		...mixedCaptureTurn(Num.sum(startMs, Num.multiply(5, MINUTE))),
		...jsonBodiesTurn(Num.sum(startMs, Num.multiply(6, MINUTE))),
		...parallelTurns(Num.sum(startMs, Num.multiply(7, MINUTE))),
	]
}

/** A turn whose message bodies are JSON documents, not prose — an event-driven
 *  agent fed a webhook payload, answering with a structured verdict. The
 *  transcript renders these as JSON: `{"a":1}` set as markdown is one paragraph
 *  with the structure collapsed. */
function jsonBodiesTurn(t: number): readonly AiSessionSpan[] {
	const event = encodeJson({
		event: "invoice.payment_failed",
		attempt: 3,
		invoice: { id: "in_1PxK2m", amount_due: 4900, currency: "usd" },
		customer: { id: "cus_9f2K", email: "billing@acme.dev" },
	})
	const verdict = encodeJson({
		action: "retry",
		delay_seconds: 3600,
		reason: "card_declined is retryable and the customer has no dunning hold",
	})
	return [
		agentSpan({
			spanId: "json-agent",
			traceId: "trace-json",
			startMs: t,
			durationMs: Num.multiply(4, SECOND),
			agentName: "dunning-agent",
			serviceName: "billing",
		}),
		llmSpan({
			spanId: "json-l1",
			parentSpanId: "json-agent",
			traceId: "trace-json",
			startMs: Num.sum(t, SECOND),
			durationMs: 1_900,
			spanName: "chat claude-haiku-4-5",
			model: "claude-haiku-4-5",
			ttftSeconds: 0.21,
			serviceName: "billing",
			genAi: {
				...usage(1_800, 96, 0.004),
				inputMessages: userMessages(event),
				outputMessages: assistantText(verdict),
				responseFinishReasons: ["end_turn"],
			},
		}),
	]
}

/**
 * The rich turn: planner-agent fans out into two lanes that overlap in time,
 * one of which delegates to a sub-agent through a `task` tool.
 *
 * The lanes carry their own trace ids while keeping the planner's span as their
 * parent — the shape a fan-out takes when the dispatch crosses a queue and the
 * runtime starts a new trace but propagates the parent span id.
 */
function richTurn(t: number): readonly AiSessionSpan[] {
	const history = [
		{ role: "system", parts: [{ type: "text", content: INVESTIGATION_SYSTEM }] },
		{ role: "user", parts: [{ type: "text", content: "which services are in the checkout path?" }] },
		{ role: "assistant", parts: [{ type: "text", content: "checkout-api, carts, inventory-holds." }] },
		{ role: "user", parts: [{ type: "text", content: INVESTIGATION_PROMPT }] },
	]

	return [
		agentSpan({
			spanId: "inv-agent",
			traceId: "trace-inv",
			startMs: t,
			durationMs: Num.multiply(64, SECOND),
			agentName: "planner-agent",
		}),
		llmSpan({
			spanId: "inv-l1",
			parentSpanId: "inv-agent",
			traceId: "trace-inv",
			startMs: t,
			durationMs: Num.multiply(3, SECOND),
			spanName: "chat claude-opus-5",
			model: "claude-opus-5",
			ttftSeconds: 0.78,
			genAi: {
				...usage(6_400, 512, 0.11),
				systemInstructions: INVESTIGATION_SYSTEM,
				inputMessages: history,
				outputMessages: assistantText(
					"I'll take the service level first: compare p95 for checkout-api either side of the deploy boundary, then fan out to whichever dependency actually moved. If the step is a clean edge at 14:20 it's the release; if it ramps, it's load.",
				),
				responseFinishReasons: ["tool_use"],
			},
		}),
		toolSpan({
			spanId: "inv-t1",
			parentSpanId: "inv-agent",
			traceId: "trace-inv",
			startMs: Num.sum(t, Num.multiply(3, SECOND)),
			durationMs: 1_420,
			serviceName: "warehouse-mcp",
			toolName: "run_sql",
			genAi: {
				toolCallId: "toolu_01H7qP",
				toolCallArguments: {
					sql: "SELECT toStartOfMinute(Timestamp) AS t, quantile(0.95)(Duration)/1e6 AS p95_ms\n  FROM traces\n WHERE ServiceName = 'checkout-api' AND SpanKind = 'Server'\n   AND Timestamp BETWEEN '2026-08-25 13:50:00' AND '2026-08-25 14:50:00'\n GROUP BY t ORDER BY t",
					max_rows: 120,
				},
				toolCallResult: p95Rows(),
			},
		}),
		llmSpan({
			spanId: "inv-l2",
			parentSpanId: "inv-agent",
			traceId: "trace-inv",
			startMs: Num.sum(t, Num.multiply(5, SECOND)),
			durationMs: Num.multiply(4, SECOND),
			spanName: "chat claude-opus-5",
			model: "claude-opus-5",
			ttftSeconds: 0.91,
			genAi: {
				...usage(21_800, 340, 0.24, 612),
				// The same instructions the first call sent: the transcript shows
				// them once and says how many calls re-sent them.
				systemInstructions: INVESTIGATION_SYSTEM,
				outputMessages: [
					{
						role: "assistant",
						parts: [
							{
								type: "thinking",
								thinking:
									"A clean step at exactly 14:20 with flat call volume rules out load. Two independent questions follow and neither blocks the other, so they can run side by side.",
							},
							{
								type: "text",
								content:
									"Clean edge at 14:20 and it holds — that's the release, not load. Two independent questions from here, so I'll run them side by side: what the release changed in the database path, and whether the extra 800ms sits inside one span or is spread across retries.",
							},
						],
					},
				],
				responseFinishReasons: ["tool_use"],
			},
		}),

		// Lane 1 — db-lane, its own trace, overlapping lane 2.
		agentSpan({
			spanId: "db-agent",
			parentSpanId: "inv-agent",
			traceId: "trace-db",
			startMs: Num.sum(t, Num.multiply(10, SECOND)),
			durationMs: Num.multiply(41, SECOND),
			agentName: "db-lane",
		}),
		llmSpan({
			spanId: "db-l1",
			parentSpanId: "db-agent",
			traceId: "trace-db",
			startMs: Num.sum(t, Num.multiply(11, SECOND)),
			durationMs: Num.multiply(2, SECOND),
			spanName: "chat claude-haiku-4-5",
			model: "claude-haiku-4-5",
			ttftSeconds: 0.34,
			genAi: {
				...usage(3_100, 288, 0.01),
				outputMessages: assistantText(
					"Pulling the DB child spans under checkout-api for the same window, grouped by statement, so a new or newly-slow query shows up as its own row rather than as aggregate latency.",
				),
				responseFinishReasons: ["tool_use"],
			},
		}),
		toolSpan({
			spanId: "db-t1",
			parentSpanId: "db-agent",
			traceId: "trace-db",
			startMs: Num.sum(t, Num.multiply(14, SECOND)),
			durationMs: 6_800,
			serviceName: "warehouse-mcp",
			toolName: "run_sql",
			genAi: {
				toolCallId: "toolu_01Kd3W",
				toolCallArguments: {
					sql: "SELECT SpanAttributes['db.query.summary'] AS stmt, count() AS calls,\n       quantile(0.95)(Duration)/1e6 AS p95_ms\n  FROM traces WHERE ParentServiceName = 'checkout-api'\n   AND SpanKind = 'Client' GROUP BY stmt ORDER BY p95_ms DESC",
				},
				toolCallResult: TRUNCATED_STATEMENT_RESULT,
			},
		}),
		// The delegation pair Maple emits: one `task` tool call, one invocation.
		toolSpan({
			spanId: "db-task",
			parentSpanId: "db-agent",
			traceId: "trace-db",
			startMs: Num.sum(t, Num.multiply(22, SECOND)),
			durationMs: Num.multiply(12, SECOND),
			toolName: "task",
			genAi: { toolCallId: "toolu_01Task", toolCallArguments: { agent: "sql-verifier" } },
		}),
		agentSpan({
			spanId: "sub-agent",
			parentSpanId: "db-task",
			traceId: "trace-db",
			startMs: Num.sum(t, Num.multiply(22, SECOND)),
			durationMs: 11_900,
			agentName: "sql-verifier",
		}),
		llmSpan({
			spanId: "sub-l1",
			parentSpanId: "sub-agent",
			traceId: "trace-db",
			startMs: Num.sum(t, Num.multiply(23, SECOND)),
			durationMs: 1_500,
			spanName: "chat claude-haiku-4-5",
			model: "claude-haiku-4-5",
			ttftSeconds: 0.26,
			genAi: {
				...usage(1_000, 176, 0.01),
				outputMessages: assistantText(
					"The carts lookup is the outlier. Checking whether it was already this slow before the deploy, so we don't blame a query that was always the top row.",
				),
				responseFinishReasons: ["tool_use"],
			},
		}),
		// No result on the tool span itself — it is echoed back into the next
		// call's input history instead, which is where the transcript finds it.
		toolSpan({
			spanId: "sub-t1",
			parentSpanId: "sub-agent",
			traceId: "trace-db",
			startMs: Num.sum(t, Num.multiply(25, SECOND)),
			durationMs: 2_710,
			serviceName: "warehouse-mcp",
			toolName: "run_sql",
			genAi: {
				toolCallId: "toolu_01Sub1",
				toolCallArguments: { sql: "SELECT … WHERE Timestamp < '2026-08-25 14:20:00'", max_rows: 20 },
			},
		}),
		llmSpan({
			spanId: "sub-l2",
			parentSpanId: "sub-agent",
			traceId: "trace-db",
			startMs: Num.sum(t, Num.multiply(29, SECOND)),
			durationMs: 1_200,
			spanName: "chat claude-haiku-4-5",
			model: "claude-haiku-4-5",
			genAi: {
				...usage(2_400, 96, 0.01),
				inputMessages: [
					{
						role: "tool",
						parts: [
							{
								type: "tool_call_response",
								id: "toolu_01Sub1",
								result: "stmt                                    p95_ms\nSELECT … FROM carts WHERE session_id = ?   41.2",
							},
						],
					},
				],
				outputMessages: assistantText(
					"41ms p95 before 14:20 against 903ms after, at unchanged call volume. Same statement, same traffic — that is a plan change, not load.",
				),
				responseFinishReasons: ["end_turn"],
			},
		}),

		// Lane 2 — trace-lane, its own trace, running at the same time as lane 1.
		agentSpan({
			spanId: "tr-agent",
			parentSpanId: "inv-agent",
			traceId: "trace-tr",
			startMs: Num.sum(t, 10_500),
			durationMs: Num.multiply(40, SECOND),
			agentName: "trace-lane",
		}),
		llmSpan({
			spanId: "tr-l1",
			parentSpanId: "tr-agent",
			traceId: "trace-tr",
			startMs: Num.sum(t, 11_500),
			durationMs: Num.multiply(2, SECOND),
			spanName: "chat claude-haiku-4-5",
			model: "claude-haiku-4-5",
			ttftSeconds: 0.3,
			genAi: {
				...usage(2_800, 204, 0.01),
				outputMessages: assistantText(
					"Taking the single worst trace after the deploy and reading its span tree end to end — if the time is one span it's a slow call, if it's several short ones it's retries.",
				),
				responseFinishReasons: ["tool_use"],
			},
		}),
		// Nothing in the session ever reports this call's result.
		toolSpan({
			spanId: "tr-t1",
			parentSpanId: "tr-agent",
			traceId: "trace-tr",
			startMs: Num.sum(t, Num.multiply(14, SECOND)),
			durationMs: 3_060,
			serviceName: "maple-mcp",
			toolName: "inspect_trace",
			genAi: {
				toolCallId: "toolu_01Rm9F",
				toolCallArguments: {
					trace_id: "3f0c9d61a48b7e2255ad",
					include_attributes: true,
					max_depth: 6,
				},
			},
		}),

		llmSpan({
			spanId: "inv-l3",
			parentSpanId: "inv-agent",
			traceId: "trace-inv",
			startMs: Num.sum(t, Num.multiply(55, SECOND)),
			durationMs: Num.multiply(6, SECOND),
			spanName: "chat claude-opus-5",
			model: "claude-opus-5",
			ttftSeconds: 1.02,
			genAi: {
				...usage(34_600, 486, 0.39, 1_204),
				outputMessages: [
					{
						role: "assistant",
						parts: [
							{
								type: "reasoning",
								content:
									"Both lanes point at the carts read, but they disagree about the shape. db-lane has p95 903ms on one statement; trace-lane's single trace never returned a result so I only have its argument list, not its findings. I should not treat the trace-side branch as corroboration.",
							},
							{ type: "redacted_thinking", data: "EroBCkYIBRgCKkBq…" },
							{
								type: "text",
								content:
									"The regression is the cart lookup: SELECT … FROM carts WHERE session_id = ? went from 41ms p95 before 14:20 to 903ms after, at unchanged call volume (18,420 calls). Same statement, same traffic, 22× the latency — that's a plan change, not load. The trace-side branch didn't return anything usable, so this rests on the warehouse numbers alone.",
							},
						],
					},
				],
				responseFinishReasons: ["end_turn"],
			},
		}),
	]
}

/** A turn whose emitter captures no message content at all — the common case. */
function captureOffTurn(t: number): readonly AiSessionSpan[] {
	return [
		agentSpan({
			spanId: "cap-agent",
			traceId: "trace-cap",
			startMs: t,
			durationMs: Num.multiply(28, SECOND),
			agentName: "reindex-agent",
			serviceName: "search-index",
		}),
		llmSpan({
			spanId: "cap-l1",
			parentSpanId: "cap-agent",
			traceId: "trace-cap",
			startMs: Num.sum(t, SECOND),
			durationMs: 2_140,
			spanName: "chat gpt-5",
			model: "gpt-5",
			ttftSeconds: 0.41,
			serviceName: "search-index",
			genAi: { ...usage(1_200, 300, 0.02), responseFinishReasons: ["tool_use"] },
		}),
		toolSpan({
			spanId: "cap-t1",
			parentSpanId: "cap-agent",
			traceId: "trace-cap",
			startMs: Num.sum(t, Num.multiply(4, SECOND)),
			durationMs: 420,
			serviceName: "search-index-mcp",
			toolName: "list_shards",
		}),
		toolSpan({
			spanId: "cap-t2",
			parentSpanId: "cap-agent",
			traceId: "trace-cap",
			startMs: Num.sum(t, Num.multiply(6, SECOND)),
			durationMs: 9_020,
			serviceName: "search-index-mcp",
			toolName: "reindex_shard",
			statusCode: "Error",
			statusMessage: "shard 3 is locked by a running merge",
			genAi: { errorType: "SHARD_LOCKED" },
		}),
		llmSpan({
			spanId: "cap-l2",
			parentSpanId: "cap-agent",
			traceId: "trace-cap",
			startMs: Num.sum(t, Num.multiply(18, SECOND)),
			durationMs: 3_100,
			spanName: "chat gpt-5",
			model: "gpt-5",
			ttftSeconds: 0.52,
			serviceName: "search-index",
			genAi: { ...usage(4_400, 420, 0.06), responseFinishReasons: ["end_turn"] },
		}),
	]
}

/** A turn that starts captured, hands off to an emitter that records prompts
 *  but not replies, and compacts its history on the way out. */
function mixedCaptureTurn(t: number): readonly AiSessionSpan[] {
	return [
		agentSpan({
			spanId: "mix-agent",
			traceId: "trace-mix",
			startMs: t,
			durationMs: Num.multiply(20, SECOND),
			agentName: "reindex-agent",
			serviceName: "search-index",
		}),
		llmSpan({
			spanId: "mix-l1",
			parentSpanId: "mix-agent",
			traceId: "trace-mix",
			startMs: t,
			durationMs: 2_600,
			spanName: "chat claude-sonnet-5",
			model: "claude-sonnet-5",
			ttftSeconds: 0.47,
			serviceName: "search-index",
			genAi: {
				...usage(5_200, 264, 0.04),
				inputMessages: userMessages(
					"retry shard 3 with the lock timeout raised, and tell me what the search-service side is doing while it runs",
				),
				outputMessages: assistantText(
					"Raising lock_timeout to 120s and re-running shard 3. I'll hand the progress question to search-service so its own summariser answers from the index side rather than me guessing from the tool output.",
				),
				responseFinishReasons: ["tool_use"],
			},
		}),
		// A different emitter: it records `gen_ai.input.messages` and nothing else.
		llmSpan({
			spanId: "mix-l2",
			parentSpanId: "mix-agent",
			traceId: "trace-mix",
			startMs: Num.sum(t, Num.multiply(8, SECOND)),
			durationMs: 1_620,
			spanName: "chat gpt-5-mini",
			model: "gpt-5-mini",
			ttftSeconds: 0.29,
			serviceName: "search-service",
			genAi: {
				...usage(3_400, 148, 0.01),
				inputMessages: [
					{
						role: "user",
						parts: [
							{
								type: "text",
								content:
									"Summarise reindex progress for shard 3 in one sentence. Use only the counters given; do not estimate a completion time.",
							},
						],
					},
				],
				responseFinishReasons: ["stop"],
			},
		}),
		toolSpan({
			spanId: "mix-t1",
			parentSpanId: "mix-agent",
			traceId: "trace-mix",
			startMs: Num.sum(t, Num.multiply(11, SECOND)),
			durationMs: 280,
			serviceName: "search-service",
			toolName: "fetch_shard_progress",
		}),
		llmSpan({
			spanId: "mix-l3",
			parentSpanId: "mix-agent",
			traceId: "trace-mix",
			startMs: Num.sum(t, Num.multiply(14, SECOND)),
			durationMs: 3_100,
			spanName: "chat claude-sonnet-5",
			model: "claude-sonnet-5",
			ttftSeconds: 0.51,
			serviceName: "search-index",
			genAi: {
				...usage(12_700, 512, 0.19),
				conversationCompacted: true,
				outputMessages: assistantText(
					"Shard 3 is at 61% with the raised timeout and no lock contention since the retry. I've replaced the earlier tool dumps with this summary to keep the window open.",
				),
				responseFinishReasons: ["end_turn"],
			},
		}),
	]
}

/**
 * A fan-out that the turn partition splits into SIBLING turns, not lanes.
 *
 * `release-triage` dispatches two checks onto a queue and waits. The queue hop
 * loses the span link, so each dispatched run roots its own trace and
 * `buildSessionTurns` reads all three as agent roots — one chapter each. The
 * dispatcher is still open while both run, so the three genuinely overlap and
 * the transcript's chapter marker has something true to report.
 *
 * Deliberately NOT keyed on `gen_ai.conversation.id`, which is the other way
 * Maple produces this shape: `findAnchors` prefers conversation ids over agent
 * roots for the WHOLE session as soon as two distinct ids exist, so stamping
 * them here would repartition the other seventeen turns into three and gut the
 * rest of the lab.
 *
 * The timings are staggered so each turn's spans all START before the next
 * turn's anchor. Turn assignment is by time, and truly interleaved emission
 * would scatter one run's later spans into its neighbour's chapter — a real
 * property of the partition, but not the one this fixture is here to show.
 */
function parallelTurns(t: number): readonly AiSessionSpan[] {
	return [
		// The dispatcher, open across both dispatched runs — it is waiting on them.
		agentSpan({
			spanId: "fan-agent",
			traceId: "trace-fan",
			startMs: t,
			durationMs: Num.multiply(46, SECOND),
			agentName: "release-triage",
		}),
		llmSpan({
			spanId: "fan-l1",
			parentSpanId: "fan-agent",
			traceId: "trace-fan",
			startMs: t,
			durationMs: Num.multiply(3, SECOND),
			spanName: "chat claude-opus-5",
			model: "claude-opus-5",
			ttftSeconds: 0.71,
			genAi: {
				...usage(8_200, 410, 0.13),
				inputMessages: userMessages(
					"the 14:20 release is still suspect — check the logs and the metrics at the same time, don't serialise them",
				),
				outputMessages: assistantText(
					"Neither check needs the other's answer, so I'll dispatch both now and read them together: log-lane takes the error stream either side of 14:20, metric-lane takes the saturation counters. Whichever comes back first, I wait for both before concluding.",
				),
				responseFinishReasons: ["tool_use"],
			},
		}),
		toolSpan({
			spanId: "fan-t1",
			parentSpanId: "fan-agent",
			traceId: "trace-fan",
			startMs: Num.sum(t, Num.multiply(4, SECOND)),
			durationMs: 380,
			serviceName: "agent-dispatch",
			toolName: "dispatch_agent",
			genAi: {
				toolCallId: "toolu_01Fan1",
				toolCallArguments: { agent: "log-lane", question: "error-rate shape either side of 14:20" },
				toolCallResult: '{"queued":true,"run_id":"run_9f21"}',
			},
		}),
		toolSpan({
			spanId: "fan-t2",
			parentSpanId: "fan-agent",
			traceId: "trace-fan",
			startMs: Num.sum(t, 4_600),
			durationMs: 340,
			serviceName: "agent-dispatch",
			toolName: "dispatch_agent",
			genAi: {
				toolCallId: "toolu_01Fan2",
				toolCallArguments: { agent: "metric-lane", question: "connection-pool saturation at 14:20" },
				toolCallResult: '{"queued":true,"run_id":"run_9f22"}',
			},
		}),

		// Dispatched run 1 — its own trace, no parent span: the queue hop lost it.
		agentSpan({
			spanId: "log-agent",
			traceId: "trace-log",
			startMs: Num.sum(t, Num.multiply(6, SECOND)),
			durationMs: Num.multiply(22, SECOND),
			agentName: "log-lane",
			serviceName: "log-worker",
		}),
		llmSpan({
			spanId: "log-l1",
			parentSpanId: "log-agent",
			traceId: "trace-log",
			startMs: Num.sum(t, 6_500),
			durationMs: Num.multiply(2, SECOND),
			spanName: "chat claude-haiku-4-5",
			model: "claude-haiku-4-5",
			ttftSeconds: 0.31,
			serviceName: "log-worker",
			genAi: {
				...usage(2_900, 240, 0.01),
				outputMessages: assistantText(
					"Counting ERROR-level lines per minute for checkout-api across 13:50–14:50, grouped by logger, so a new message type shows up as its own series instead of vanishing into the total.",
				),
				responseFinishReasons: ["tool_use"],
			},
		}),
		toolSpan({
			spanId: "log-t1",
			parentSpanId: "log-agent",
			traceId: "trace-log",
			startMs: Num.sum(t, Num.multiply(9, SECOND)),
			durationMs: Num.multiply(6, SECOND),
			serviceName: "maple-mcp",
			toolName: "search_logs",
			genAi: {
				toolCallId: "toolu_01Log1",
				toolCallArguments: {
					query: "service:checkout-api level:ERROR",
					from: "2026-08-25T13:50:00Z",
					to: "2026-08-25T14:50:00Z",
					group_by: "logger",
				},
				toolCallResult:
					"logger                          before  after\ncarts.pool.ConnectionPool           0    1841\ncheckout.api.RequestHandler        12      14",
			},
		}),
		llmSpan({
			spanId: "log-l2",
			parentSpanId: "log-agent",
			traceId: "trace-log",
			startMs: Num.sum(t, Num.multiply(16, SECOND)),
			durationMs: Num.multiply(2, SECOND),
			spanName: "chat claude-haiku-4-5",
			model: "claude-haiku-4-5",
			ttftSeconds: 0.28,
			serviceName: "log-worker",
			genAi: {
				...usage(4_100, 198, 0.02),
				outputMessages: assistantText(
					"1,841 ConnectionPool errors after 14:20 against none before, while the request handler's own error count barely moves. The failure is in getting a connection, not in the request.",
				),
				responseFinishReasons: ["end_turn"],
			},
		}),

		// Dispatched run 2 — starts while run 1 is still open, and outlives it.
		agentSpan({
			spanId: "met-agent",
			traceId: "trace-met",
			startMs: Num.sum(t, Num.multiply(17, SECOND)),
			durationMs: Num.multiply(20, SECOND),
			agentName: "metric-lane",
			serviceName: "metric-worker",
		}),
		llmSpan({
			spanId: "met-l1",
			parentSpanId: "met-agent",
			traceId: "trace-met",
			startMs: Num.sum(t, 17_500),
			durationMs: Num.multiply(2, SECOND),
			spanName: "chat claude-haiku-4-5",
			model: "claude-haiku-4-5",
			ttftSeconds: 0.33,
			serviceName: "metric-worker",
			genAi: {
				...usage(3_300, 216, 0.01),
				outputMessages: assistantText(
					"Reading pool utilisation and wait time for the carts datasource on either side of the boundary. If utilisation pins at 1.0 the pool is the ceiling; if it doesn't, the slowness is downstream of it.",
				),
				responseFinishReasons: ["tool_use"],
			},
		}),
		toolSpan({
			spanId: "met-t1",
			parentSpanId: "met-agent",
			traceId: "trace-met",
			startMs: Num.sum(t, Num.multiply(21, SECOND)),
			durationMs: Num.multiply(7, SECOND),
			serviceName: "maple-mcp",
			toolName: "query_data",
			genAi: {
				toolCallId: "toolu_01Met1",
				toolCallArguments: {
					metric: "db.client.connection.pool.utilization",
					filters: { "pool.name": "carts" },
					step: "1m",
				},
				toolCallResult:
					"t       utilization  wait_ms_p95\n14:18          0.41          2\n14:22          1.00        780\n14:40          1.00        812",
			},
		}),
		llmSpan({
			spanId: "met-l2",
			parentSpanId: "met-agent",
			traceId: "trace-met",
			startMs: Num.sum(t, Num.multiply(30, SECOND)),
			durationMs: 2_400,
			spanName: "chat claude-haiku-4-5",
			model: "claude-haiku-4-5",
			ttftSeconds: 0.3,
			serviceName: "metric-worker",
			genAi: {
				...usage(5_600, 262, 0.02),
				outputMessages: assistantText(
					"Pool utilisation goes to 1.00 at 14:22 and stays there, with p95 wait climbing from 2ms to 780ms. The carts pool is saturated from the release onward.",
				),
				responseFinishReasons: ["end_turn"],
			},
		}),
	]
}
