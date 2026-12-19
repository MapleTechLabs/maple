import { describe, expect, it } from "vitest"

import { agentSpan, llmSpan, toolSpan } from "./span-test-support"

import { buildSessionTurns } from "./session-turns"
import { Array as Arr } from "effect"

const SECOND = 1000

describe("buildSessionTurns", () => {
	it("falls back to one turn per trace when nothing marks a boundary", () => {
		const turns = buildSessionTurns([
			llmSpan({ spanId: "a", traceId: "trace-1", startMs: 0, durationMs: SECOND }),
			llmSpan({ spanId: "b", traceId: "trace-2", startMs: 60 * SECOND, durationMs: SECOND }),
		])

		expect(Arr.map(turns, (turn) => turn.anchorKind)).toEqual(["trace", "trace"])
		expect(Arr.map(turns, (turn) => turn.traceIds)).toEqual([["trace-1"], ["trace-2"]])
	})

	it("lets one turn span several traces", () => {
		const turns = buildSessionTurns([
			agentSpan({ spanId: "agent", traceId: "trace-1", startMs: 0, durationMs: 30 * SECOND }),
			// The tool worker is a separate service and starts its own trace.
			toolSpan({ spanId: "tool", traceId: "trace-2", startMs: 5 * SECOND, durationMs: SECOND }),
		])

		expect(turns).toHaveLength(1)
		expect(Arr.getUnsafe(turns, 0).traceIds).toEqual(["trace-1", "trace-2"])
	})
})

describe("turn labels", () => {
	const labelFor = (inputMessages: unknown) =>
		Arr.getUnsafe(
			buildSessionTurns([
				agentSpan({
					spanId: "agent",
					startMs: 0,
					durationMs: SECOND,
					genAi: { operationName: "invoke_agent", inputMessages },
				}),
			]),
			0,
		).label

	// Vendors write "User" as readily as "user", and the transcript's own row
	// builders already read the role case-insensitively.
	it("reads a capitalised role", () => {
		expect(labelFor([{ role: "User", content: "restart the ingest worker" }])).toBe(
			"restart the ingest worker",
		)
	})
})
