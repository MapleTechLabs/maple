/**
 * `promptFromHistory` — what a new run actually replays to the model.
 *
 * This is where a long conversation either keeps its beginning or loses it. Dropping the head is
 * all it does: summarizing across turns was half-built here once, behind a durable event nothing
 * ever wrote, and is gone.
 */
import { ChatMessage, ChatToolCall } from "@maple/domain/chat-session"
import { assert, describe, it } from "vitest"
import { promptFromHistory } from "./run"
import { Array as Arr } from "effect"

let seq = 0

const message = (
	role: "user" | "assistant",
	text: string,
	toolCalls: ReadonlyArray<ChatToolCall> = [],
): ChatMessage =>
	new ChatMessage({
		id: `m${(seq += 1)}`,
		role,
		text,
		toolCalls,
		createdAt: seq,
		startSeq: seq,
	})

const textOf = (messages: ReadonlyArray<{ content: ReadonlyArray<unknown> }>) =>
	Arr.map(messages, (m) =>
		Arr.join(
			Arr.map(m.content, (part) => (part as { text?: string }).text ?? ""),
			"",
		),
	)

describe("promptFromHistory", () => {
	it("replays the conversation in order", () => {
		seq = 0
		const replayed = promptFromHistory([
			message("user", "why is checkout slow?"),
			message("assistant", "Looking."),
			message("user", "and payments?"),
		])

		assert.deepEqual(textOf(replayed), ["why is checkout slow?", "Looking.", "and payments?"])
		assert.deepEqual(
			Arr.map(replayed, (m) => m.role),
			["user", "assistant", "user"],
		)
	})
})
