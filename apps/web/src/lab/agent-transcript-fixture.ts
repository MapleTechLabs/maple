// The agent transcript bench fixture (`buildLargeSessionFixture`),
// a session big enough to hurt: every call carries its prompt and reply, every tool a large result.

import type { AiSessionGenAiValues, AiSessionSpan } from "@maple/domain/http"
import { agentSpan, llmSpan, toolSpan, userMessages } from "@maple/agent-sessions/testing"
import { Number as Num, DateTime, Array as Arr, String as Str } from "effect"

const SECOND = 1000
const TURN_GAP_MS = Num.multiply(90, SECOND)
const VENDOR_ID = "claude_agent_sdk"

/** Deterministic, so two runs of the bench render the same bytes. */
function mulberry32(seed: number): () => number {
	let state = seed >>> 0
	return () => {
		state = Num.sum(state, 0x6d2b79f5) >>> 0
		let t = state
		t = Math.imul(t ^ (t >>> 15), t | 1)
		t ^= Num.sum(t, Math.imul(t ^ (t >>> 7), t | 61))
		return Num.divideUnsafe((t ^ (t >>> 14)) >>> 0, 4294967296)
	}
}

const WORDS = Str.split(" ")(
	"retry backoff webhook idempotency charge invoice customer ledger dispatch queue partition replica latency p95 deploy rollback config jitter attempt handler schema migration index cursor",
)

function prose(random: () => number, words: number): string {
	const out: string[] = []
	for (let i = 0; i < words; i = Num.increment(i)) {
		const word = Arr.getUnsafe(WORDS, Math.floor(Num.multiply(random(), WORDS.length)))
		out.push(i > 0 && Num.remainder(i, 17) === 0 ? `${word}.` : word)
	}
	return Arr.join(out, " ")
}

const SYSTEM_INSTRUCTIONS = Arr.join(
	[
		"You are a careful coding agent working in a payments monorepo.",
		"",
		"## Rules",
		"",
		...Array.from(
			{ length: 160 },
			(_, i) => `${Num.increment(i)}. Rule ${Num.increment(i)}: ${prose(mulberry32(i), 14)}`,
		),
	],
	"\n",
)

function markdownReply(random: () => number, paragraphs: number): string {
	const blocks: string[] = []
	for (let p = 0; p < paragraphs; p = Num.increment(p)) {
		blocks.push(prose(random, Num.sum(40, Math.floor(Num.multiply(random(), 50)))))
		if (Num.remainder(p, 3) === 1) {
			blocks.push(
				Arr.join(
					[
						"```ts",
						...Array.from(
							{ length: 12 },
							(_, i) => `const step${i} = retry(${i}, { jitter: ${random().toFixed(3)} })`,
						),
						"```",
					],
					"\n",
				),
			)
		}
		if (Num.remainder(p, 4) === 2) {
			blocks.push(
				Arr.join(
					Array.from({ length: 5 }, (_, i) => `- **item ${i}**: ${prose(random, 9)}`),
					"\n",
				),
			)
		}
	}
	return Arr.join(blocks, "\n\n")
}

/** A warehouse-shaped result: rows of one query, sized by `rows`. */
function jsonResult(random: () => number, rows: number): Record<string, unknown> {
	return {
		query_id: `q_${Math.floor(Num.multiply(random(), 1e9)).toString(16)}`,
		elapsed_ms: Num.round(Num.multiply(random(), 4000), 0),
		rows: Array.from({ length: rows }, (_, i) => ({
			t: DateTime.formatIso(
				DateTime.makeUnsafe(Num.sum(Date.UTC(2026, 7, 25, 13, 50), Num.multiply(i, 60_000))),
			),
			service: `checkout-api-${Num.remainder(i, 7)}`,
			p95_ms: Number(Num.sum(80, Num.multiply(random(), 900)).toFixed(2)),
			count: Math.floor(Num.multiply(random(), 5000)),
			error_rate: Number(Num.multiply(random(), 0.05).toFixed(4)),
			region: random() > 0.5 ? "eu-central-1" : "us-east-1",
		})),
	}
}

function textResult(random: () => number, lines: number): string {
	return Arr.join(
		Array.from(
			{ length: lines },
			(_, i) => `${Str.padStart(4, " ")(String(Num.increment(i)))}  ${prose(random, 10)}`,
		),
		"\n",
	)
}

function usage(inputTokens: number, outputTokens: number): AiSessionGenAiValues {
	return {
		mapleInputTokens: inputTokens,
		mapleOutputTokens: outputTokens,
		mapleCost: Num.sum(Num.multiply(inputTokens, 0.000003), Num.multiply(outputTokens, 0.000015)),
	}
}

/**
 * `turns` turns, each: one agent span, three model calls (the last one the
 * closing reply, the others each dispatching a tool), and two tool spans whose
 * results run from ten kilobytes to a few hundred.
 */
export function buildLargeSessionFixture(turns: number, seed = 1): readonly AiSessionSpan[] {
	const random = mulberry32(seed)
	const spans: AiSessionSpan[] = []
	const tools = ["run_sql", "read_file", "search_traces", "grep_repo"]

	for (let turn = 0; turn < turns; turn = Num.increment(turn)) {
		const traceId = `trace-big-${turn}`
		const agentId = `big-${turn}-agent`
		const t = Num.multiply(turn, TURN_GAP_MS)
		spans.push(
			agentSpan({
				spanId: agentId,
				traceId,
				startMs: t,
				durationMs: Num.multiply(60, SECOND),
				agentName: "coding-agent",
				vendorId: VENDOR_ID,
			}),
		)
		const prompt = `${prose(random, Num.sum(30, Math.floor(Num.multiply(random(), 600))))}\n\n\`\`\`\n${textResult(random, 8)}\n\`\`\``
		for (let call = 0; call < 3; call = Num.increment(call)) {
			const closing = call === 2
			const tool = closing ? undefined : tools[Num.remainder(Num.sum(turn, call), tools.length)]
			const callId = `big-${turn}-${call}`
			spans.push(
				llmSpan({
					spanId: `big-${turn}-l${call}`,
					parentSpanId: agentId,
					traceId,
					startMs: Num.sum(t, Num.multiply(Num.multiply(call, 20), SECOND)),
					durationMs: Num.multiply(4, SECOND),
					spanName: "chat claude-opus-5",
					model: "claude-opus-5",
					ttftSeconds: 0.6,
					vendorId: VENDOR_ID,
					genAi: {
						...usage(
							Num.sum(Num.sum(20_000, Num.multiply(turn, 3_000)), Num.multiply(call, 4_000)),
							Num.sum(800, Num.multiply(call, 400)),
						),
						systemInstructions: SYSTEM_INSTRUCTIONS,
						inputMessages: call === 0 ? userMessages(prompt) : undefined,
						outputMessages: [
							{
								role: "assistant",
								parts: [
									...(Num.remainder(call, 2) === 0
										? [
												{
													type: "reasoning",
													content: prose(
														random,
														Num.sum(200, Math.floor(Num.multiply(random(), 200))),
													),
												},
											]
										: []),
									{
										type: "text",
										content: markdownReply(
											random,
											closing ? Num.sum(6, Math.floor(Num.multiply(random(), 6))) : 1,
										),
									},
									...(tool === undefined
										? []
										: [
												{
													type: "tool_call",
													id: callId,
													name: tool,
													arguments: {
														sql: `SELECT * FROM traces WHERE turn = ${turn} AND call = ${call}`,
														filters: Array.from({ length: 12 }, (_, i) => ({
															key: `attr.${i}`,
															value: prose(random, 3),
														})),
													},
												},
											]),
								],
							},
						],
						responseFinishReasons: [closing ? "stop" : "tool_use"],
					},
				}),
			)
			if (tool !== undefined) {
				const textual = Num.remainder(Num.sum(Num.multiply(turn, 3), call), 6) === 0
				spans.push(
					toolSpan({
						spanId: `big-${turn}-t${call}`,
						parentSpanId: agentId,
						traceId,
						startMs: Num.sum(
							Num.sum(t, Num.multiply(Num.multiply(call, 20), SECOND)),
							Num.multiply(5, SECOND),
						),
						durationMs: Num.multiply(2, SECOND),
						serviceName: "warehouse-mcp",
						toolName: tool,
						vendorId: VENDOR_ID,
						genAi: {
							toolCallId: callId,
							toolCallArguments: {
								sql: `SELECT * FROM traces WHERE turn = ${turn} AND call = ${call}`,
								filters: Array.from({ length: 12 }, (_, i) => ({
									key: `attr.${i}`,
									value: prose(random, 3),
								})),
							},
							toolCallResult: textual
								? textResult(random, Num.sum(300, Math.floor(Num.multiply(random(), 300))))
								: jsonResult(random, Num.sum(80, Math.floor(Num.multiply(random(), 1_200)))),
						},
					}),
				)
			}
		}
	}
	return spans
}
