import { assert, describe, expect, it } from "vitest"

import type { AiSessionSpan } from "@maple/domain/http/ai-sessions"

import { buildAgentSessionFixture } from "./agent-session-fixture"
import { buildSessionTurns } from "./session-turns"
import { buildTranscript, payload, type TranscriptInput, type TranscriptRow } from "./session-transcript"
import { sessionToolResults } from "./span-detail"
import { agentSpan, llmSpan, makeSpan, toolSpan, T0 } from "./span-test-support"
import { Array as Arr, Option } from "effect"

const SECOND = 1000

function transcript(spans: readonly AiSessionSpan[], overrides: Partial<TranscriptInput> = {}) {
	return buildTranscript({
		turns: buildSessionTurns(spans),
		toolResults: sessionToolResults(spans),
		query: "",
		showThinking: true,
		hasMore: false,
		collapsedTurns: new Set(),
		...overrides,
	})
}

const kinds = (rows: readonly TranscriptRow[]) => Arr.map(rows, (row) => row.kind)

/**
 * The one row of a kind, or a failure.
 *
 * `rows.find(...)?.kind === "tool" && row.failed` is happy either way — it
 * passes when the row is missing, which is exactly the regression a test of the
 * row's contents is meant to catch.
 */
function findRow<K extends TranscriptRow["kind"]>(
	rows: readonly TranscriptRow[],
	kind: K,
): Extract<TranscriptRow, { kind: K }> {
	return Option.getOrThrowWith(
		Arr.findFirst(
			rows,
			(candidate): candidate is Extract<TranscriptRow, { kind: K }> => candidate.kind === kind,
		),
		() => new Error(`no ${kind} row in [${Arr.join(kinds(rows), ", ")}]`),
	)
}

function findRows<K extends TranscriptRow["kind"]>(
	rows: readonly TranscriptRow[],
	kind: K,
): readonly Extract<TranscriptRow, { kind: K }>[] {
	return Arr.filter(rows, (row): row is Extract<TranscriptRow, { kind: K }> => row.kind === kind)
}

/** One agent-rooted turn: an agent span plus whatever ran under it. */
function turnSpans(input: {
	readonly agentId?: string
	readonly agentName?: string
	readonly traceId?: string
	readonly startMs: number
	readonly durationMs: number
	readonly children: readonly AiSessionSpan[]
}): readonly AiSessionSpan[] {
	return [
		agentSpan({
			spanId: input.agentId ?? "agent",
			traceId: input.traceId ?? "trace-1",
			startMs: input.startMs,
			durationMs: input.durationMs,
			agentName: input.agentName ?? "planner-agent",
		}),
		...input.children,
	]
}

describe("buildTranscript — lanes and parallel markers", () => {
	// Concurrent tool calls are the normal shape of an agent loop; marking them
	// would bury the forks that matter.
	it("never marks concurrent leaf tools as parallel", () => {
		const spans = turnSpans({
			startMs: 0,
			durationMs: 10 * SECOND,
			children: [
				toolSpan({
					spanId: "t1",
					parentSpanId: "agent",
					startMs: 0,
					durationMs: 5 * SECOND,
					toolName: "a",
				}),
				toolSpan({
					spanId: "t2",
					parentSpanId: "agent",
					startMs: SECOND,
					durationMs: 5 * SECOND,
					toolName: "b",
				}),
			],
		})
		expect(kinds(transcript(spans))).not.toContain("parallel")
	})
})

it("buildTranscript — message extraction", () => {
	{
		// splits reasoning out of the reply and drops it when Thinking is off
		const spans = turnSpans({
			startMs: 0,
			durationMs: 5 * SECOND,
			children: [
				llmSpan({
					spanId: "l1",
					parentSpanId: "agent",
					startMs: 0,
					durationMs: SECOND,
					genAi: {
						outputMessages: [
							{
								role: "assistant",
								parts: [
									{ type: "thinking", thinking: "both lanes point at the carts read" },
									{ type: "text", content: "the regression is the cart lookup" },
								],
							},
						],
					},
				}),
			],
		})

		expect.soft(kinds(transcript(spans))).toEqual(["turn", "thinking", "assistant"])
		expect.soft(kinds(transcript(spans, { showThinking: false }))).toEqual(["turn", "assistant"])
	}
	{
		// labels a redacted thinking block without inventing text for it
		const spans = turnSpans({
			startMs: 0,
			durationMs: 5 * SECOND,
			children: [
				llmSpan({
					spanId: "l1",
					parentSpanId: "agent",
					startMs: 0,
					durationMs: SECOND,
					genAi: {
						outputMessages: [
							{ role: "assistant", parts: [{ type: "redacted_thinking", data: "AAAA" }] },
						],
					},
				}),
			],
		})

		const thinking = findRow(transcript(spans), "thinking")
		expect.soft(thinking.redacted).toBe(true)
		expect.soft(thinking.text).toBeUndefined()
	}
})

describe("buildTranscript — tool calls", () => {
	it("does not double-count a call that both a message and a tool span describe", () => {
		const spans = turnSpans({
			startMs: 0,
			durationMs: 5 * SECOND,
			children: [
				llmSpan({
					spanId: "l1",
					parentSpanId: "agent",
					startMs: 0,
					durationMs: SECOND,
					genAi: {
						outputMessages: [
							{
								role: "assistant",
								parts: [{ type: "tool_call", id: "toolu_1", name: "run_sql", arguments: {} }],
							},
						],
					},
				}),
				toolSpan({
					spanId: "t1",
					parentSpanId: "agent",
					startMs: 2 * SECOND,
					durationMs: SECOND,
					toolName: "run_sql",
					genAi: { toolCallId: "toolu_1", toolCallResult: "ok" },
				}),
			],
		})

		const tools = Arr.filter(transcript(spans), (row) => row.kind === "tool")
		expect(tools).toHaveLength(1)
		expect(Arr.getUnsafe(tools, 0).fromMessageOnly).toBe(false)
	})
})

describe("payload", () => {
	// The emitter recorded that it cut the payload and kept none of it. There is
	// nothing to show, and saying so is not the same as showing an empty payload.
	it("keeps the truncation flag on an envelope with no prefix", () => {
		expect(payload(JSON.stringify({ truncated: true }))).toStrictEqual({
			text: "",
			byteLength: 0,
			lineCount: 0,
			truncatedByEmitter: true,
		})
	})
})

describe("buildTranscript — session-level states", () => {
	it("drops the app's own HTTP spans and de-duplicates repeated span ids", () => {
		const tool = toolSpan({
			spanId: "t1",
			parentSpanId: "agent",
			startMs: 0,
			durationMs: SECOND,
			toolName: "run_sql",
		})
		const spans = [
			...turnSpans({ startMs: 0, durationMs: 5 * SECOND, children: [tool, tool] }),
			makeSpan({
				spanId: "http",
				parentSpanId: "agent",
				spanName: "SELECT carts",
				startMs: 0,
				durationMs: SECOND,
			}),
		]
		expect(Arr.filter(transcript(spans), (row) => row.kind === "tool")).toHaveLength(1)
	})
})

describe("buildTranscript — parallel clustering", () => {
	/** Three lanes under one parent, each overlapping only its neighbour. */
	const chain = [
		agentSpan({ spanId: "agent", startMs: 0, durationMs: 40 * SECOND, agentName: "planner-agent" }),
		agentSpan({
			spanId: "lane-a",
			parentSpanId: "agent",
			startMs: SECOND,
			durationMs: 10 * SECOND,
			agentName: "a-lane",
		}),
		agentSpan({
			spanId: "lane-b",
			parentSpanId: "agent",
			startMs: 5 * SECOND,
			durationMs: 10 * SECOND,
			agentName: "b-lane",
		}),
		agentSpan({
			spanId: "lane-c",
			parentSpanId: "agent",
			startMs: 12 * SECOND,
			durationMs: 8 * SECOND,
			agentName: "c-lane",
		}),
	]

	it("keeps a staggered run in one cluster", () => {
		const rows = transcript(chain)
		const marker = findRow(rows, "parallel")
		expect(Arr.map(marker.lanes, (lane) => lane.agentName)).toEqual(["a-lane", "b-lane", "c-lane"])
		// The window runs forwards, whatever the stagger does.
		expect(marker.startMs).toBe(T0 + SECOND)
		expect(marker.endMs).toBe(T0 + 20 * SECOND)
		// A chain has no window all three shared, and the marker says so rather
		// than reporting one that runs backwards.
		expect(marker.overlapStartMs).toBeUndefined()
		expect(marker.overlapEndMs).toBeUndefined()
	})
})

describe("buildTranscript — capture notes", () => {
	const captured = (index: number) =>
		turnSpans({
			agentId: `agent-${index}`,
			traceId: `trace-${index}`,
			startMs: index * 60 * SECOND,
			durationMs: 10 * SECOND,
			children: [
				llmSpan({
					spanId: `l-${index}`,
					parentSpanId: `agent-${index}`,
					startMs: index * 60 * SECOND,
					durationMs: SECOND,
					genAi: {
						outputMessages: [
							{ role: "assistant", parts: [{ type: "text", content: `a${index}` }] },
						],
					},
				}),
			],
		})
	const silent = (index: number) =>
		turnSpans({
			agentId: `agent-${index}`,
			traceId: `trace-${index}`,
			startMs: index * 60 * SECOND,
			durationMs: 10 * SECOND,
			children: [
				llmSpan({
					spanId: `l-${index}`,
					parentSpanId: `agent-${index}`,
					startMs: index * 60 * SECOND,
					durationMs: SECOND,
				}),
			],
		})

	// A turn-scope note must not read as a claim about the whole session.
	it("scopes a per-turn note to the turn", () => {
		const rows = transcript([...captured(0), ...captured(1), ...captured(2), ...silent(9)])
		const note = findRow(rows, "note")
		if (note.noteKind !== "capture-off") throw new Error("expected a capture-off note")
		expect(note.scope).toBe("turn")
		expect(note.anyCaptured).toBe(false)
	})
})

describe("buildTranscript — lane outcomes", () => {
	const lane = (statusCode: "Ok" | "Error") => [
		agentSpan({ spanId: "agent", startMs: 0, durationMs: 30 * SECOND, agentName: "planner-agent" }),
		agentSpan({
			spanId: "lane",
			parentSpanId: "agent",
			startMs: SECOND,
			durationMs: 10 * SECOND,
			agentName: "db-lane",
			statusCode,
		}),
	]

	it("closes a lane as failed when the sub-agent's span failed", () => {
		expect(findRow(transcript(lane("Error")), "lane-close").failed).toBe(true)
		expect(findRow(transcript(lane("Ok")), "lane-close").failed).toBe(false)
	})
})

describe("buildTranscript — filtering", () => {
	const laneSpans = [
		agentSpan({ spanId: "agent", startMs: 0, durationMs: 30 * SECOND, agentName: "planner-agent" }),
		agentSpan({
			spanId: "lane",
			parentSpanId: "agent",
			startMs: SECOND,
			durationMs: 10 * SECOND,
			agentName: "db-lane",
		}),
		toolSpan({
			spanId: "t1",
			parentSpanId: "lane",
			startMs: 2 * SECOND,
			durationMs: SECOND,
			toolName: "run_sql",
			genAi: { toolCallId: "toolu_1", toolCallArguments: { table: "carts" } },
		}),
	]

	// The chrome that gave a row its indentation is gone with the filter on, so
	// the indentation would point at nothing.
	it("flattens the rows a filter leaves behind", () => {
		const rows = transcript(laneSpans, { query: "carts" })
		expect(kinds(rows)).toEqual(["turn", "tool"])
		expect(findRow(rows, "tool").depth).toBe(0)
	})
})

describe("buildTranscript — row keys", () => {
	// Row keys are the virtualizer's identity AND the disclosure set's, so a
	// collision makes two blocks open and close together.
	it("gives every row of the richest fixture a unique key", () => {
		const spans = buildAgentSessionFixture()
		const rows = buildTranscript({
			turns: buildSessionTurns(spans),
			toolResults: sessionToolResults(spans),
			query: "",
			showThinking: true,
			hasMore: true,
			collapsedTurns: new Set(),
		})
		expect(rows.length).toBeGreaterThan(20)
		expect(new Set(Arr.map(rows, (row) => row.key)).size).toBe(rows.length)
	})
})

describe("buildTranscript — parallel turns", () => {
	/**
	 * One turn per conversation id, the partition a Maple fan-out produces: the
	 * parent and each sub-agent carry their own id, so they arrive as siblings
	 * rather than as lanes inside one turn.
	 */
	function conversationTurn(input: {
		readonly id: string
		readonly agentName: string
		readonly startMs: number
		readonly durationMs: number
		readonly text?: string
	}): readonly AiSessionSpan[] {
		const conversationId = `conv-${input.id}`
		return [
			agentSpan({
				spanId: `${input.id}-agent`,
				traceId: `trace-${input.id}`,
				startMs: input.startMs,
				durationMs: input.durationMs,
				agentName: input.agentName,
				genAi: { conversationId },
			}),
			llmSpan({
				spanId: `${input.id}-l1`,
				parentSpanId: `${input.id}-agent`,
				traceId: `trace-${input.id}`,
				startMs: input.startMs,
				durationMs: SECOND,
				genAi: {
					conversationId,
					outputMessages: [
						{
							role: "assistant",
							parts: [{ type: "text", content: input.text ?? input.agentName }],
						},
					],
				},
			}),
		]
	}

	it("keeps a staggered run in one cluster", () => {
		const staggered = [
			...conversationTurn({ id: "a", agentName: "a-lane", startMs: 0, durationMs: 10 * SECOND }),
			...conversationTurn({
				id: "b",
				agentName: "b-lane",
				startMs: 5 * SECOND,
				durationMs: 10 * SECOND,
			}),
			...conversationTurn({
				id: "c",
				agentName: "c-lane",
				startMs: 12 * SECOND,
				durationMs: 8 * SECOND,
			}),
		]
		const rows = transcript(staggered)
		expect(findRows(rows, "parallel-turns")).toHaveLength(1)

		const marker = findRow(rows, "parallel-turns")
		expect(Arr.map(marker.turns, (ref) => ref.turn.agentName)).toEqual(["a-lane", "b-lane", "c-lane"])
		expect(marker.startMs).toBe(T0)
		expect(marker.endMs).toBe(T0 + 20 * SECOND)
		// A chain has no window all three shared, and the marker says so rather
		// than reporting one that runs backwards.
		expect(marker.overlapStartMs).toBeUndefined()
		expect(marker.overlapEndMs).toBeUndefined()
		// Every member of the chain hangs off the one marker.
		for (const header of findRows(rows, "turn")) expect(header.depth).toBe(1)
	})
})

/**
 * The two halves together: the turn partition files each concurrent lane's
 * spans into its own chapter, and the chapter marker then announces that the
 * chapters ran at once.
 *
 * Shaped like a planner/lanes/validator fan-out (Maple's investigations once
 * emitted it): a planner pass, three hypothesis lanes launched together with their
 * own `gen_ai.conversation.id`, a validator pass. Each lane ends on a final chat and an `execute_tool submit_candidate`
 * long after the last lane anchored: the spans a time-ordered partition used to
 * dump into whichever lane started last, where they rendered at depth 0 under a
 * chapter that never ran them.
 */
describe("buildTranscript — investigation fan-out", () => {
	const LANES = ["hypothesis-0", "hypothesis-1", "hypothesis-2"] as const

	function fanout(): readonly AiSessionSpan[] {
		const reply = (content: string) => [{ role: "assistant", parts: [{ type: "text", content }] }]
		return [
			agentSpan({
				spanId: "planner-agent",
				traceId: "trace-inv",
				startMs: 0,
				durationMs: 8 * SECOND,
				agentName: "planner",
				genAi: { conversationId: "inv_1_planner" },
			}),
			...Arr.flatMap(LANES, (lane, index) => {
				const conversationId = `inv_1_${lane}`
				const opensAt = 10 * SECOND + index * 300
				return [
					agentSpan({
						spanId: `${lane}-agent`,
						traceId: "trace-inv",
						startMs: opensAt,
						durationMs: 120 * SECOND,
						agentName: lane,
						genAi: { conversationId },
					}),
					llmSpan({
						spanId: `${lane}-chat-1`,
						parentSpanId: `${lane}-agent`,
						traceId: "trace-inv",
						startMs: opensAt + SECOND,
						durationMs: 3 * SECOND,
						genAi: { conversationId, outputMessages: reply(`${lane} opening read`) },
					}),
					llmSpan({
						spanId: `${lane}-chat-2`,
						parentSpanId: `${lane}-agent`,
						traceId: "trace-inv",
						startMs: opensAt + 100 * SECOND,
						durationMs: 4 * SECOND,
						genAi: { conversationId, outputMessages: reply(`${lane} final answer`) },
					}),
					toolSpan({
						spanId: `${lane}-submit`,
						parentSpanId: `${lane}-agent`,
						traceId: "trace-inv",
						startMs: opensAt + 110 * SECOND,
						durationMs: SECOND,
						toolName: "submit_candidate",
						genAi: {
							conversationId,
							toolCallId: `call-${lane}`,
							toolCallResult: `${lane} filed`,
						},
					}),
				]
			}),
			agentSpan({
				spanId: "validator-agent",
				traceId: "trace-inv",
				startMs: 140 * SECOND,
				durationMs: 10 * SECOND,
				agentName: "validator",
				genAi: { conversationId: "inv_1_validator" },
			}),
		]
	}

	it("announces the concurrent lanes as chapters that ran at once", () => {
		const rows = transcript(fanout())
		const marker = findRow(rows, "parallel-turns")

		expect(Arr.map(marker.turns, (ref) => ref.turn.agentName)).toEqual([...LANES])
		// All three really were open together, so a window is reported — and it
		// runs forwards.
		expect(marker.overlapStartMs).toBeDefined()
		expect(marker.overlapEndMs).toBeDefined()
		expect(marker.overlapStartMs!).toBeLessThan(marker.overlapEndMs!)

		// The marker opens the cluster: it sits directly before the first lane's
		// header, and the planner's chapter is untouched ahead of it.
		const markerAt = rows.indexOf(marker)
		const next = rows[markerAt + 1]
		assert.isDefined(next)
		expect(next.kind).toBe("turn")
		expect(next.kind === "turn" && next.turn.agentName).toBe("hypothesis-0")
	})
})
