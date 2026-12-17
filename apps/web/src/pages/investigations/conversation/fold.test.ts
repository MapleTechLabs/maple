import {
	ChatMessage,
	ChatToolCall,
	decodeChatEventPayload,
	encodeChatEventPayload,
	type ChatEventInput,
} from "@maple/domain/chat-session"
import { assert, describe, it } from "vitest"
import { applyChatEvent, historyMessageToUIMessage } from "./fold"
import type { UIMessage } from "./ui-message"
import { Array as Arr, Option } from "effect"

// A turn that ends with calls in flight: Stop, a failure or the step limit. They never settle.

const events: ReadonlyArray<ChatEventInput> = [
	{ type: "turn-start", messageId: "a1" },
	{ type: "tool-call", messageId: "a1", callId: "c1", name: "run_sql", input: {} },
	{ type: "tool-call", messageId: "a1", callId: "c2", name: "create_dashboard", input: {}, proposed: true },
	{ type: "turn-end", messageId: "a1", reason: "aborted" },
]

const toolStates = (message: UIMessage | undefined) =>
	Option.getOrUndefined(
		Option.map(Option.fromUndefinedOr(message), (message) =>
			Arr.flatMap(message.parts, (part) => (part._tag === "dynamic-tool" ? [part.state] : [])),
		),
	)

describe("a turn that ends with calls unsettled", () => {
	it("stops them in the live view, but keeps a proposal open", () => {
		const messages = Arr.reduce<(typeof events)[number], ReadonlyArray<UIMessage>>(
			events,
			[],
			(folded, input, index) =>
				applyChatEvent(folded, decodeChatEventPayload(encodeChatEventPayload(input), index + 1), 10),
		)
		assert.deepStrictEqual(toolStates(messages[0]), ["output-stopped", "proposed"])
	})

	it("stops a sub-agent's unsettled calls when the sub-agent's own turn ends", () => {
		const task = { id: "t1", agent: "pr-review-worker", parentMessageId: "a1" }
		const sequence: ReadonlyArray<ChatEventInput> = [
			{ type: "turn-start", messageId: "a1" },
			{ type: "tool-call", messageId: "a1", callId: "t1", name: "task_pr-review-worker", input: {} },
			{ type: "turn-start", messageId: "t1", task },
			{ type: "tool-call", messageId: "t1", callId: "s1", name: "pr_file_diff", input: {}, task },
			{ type: "turn-end", messageId: "t1", reason: "error", task },
		]
		const [message] = Arr.reduce<(typeof sequence)[number], ReadonlyArray<UIMessage>>(
			sequence,
			[],
			(folded, input, index) =>
				applyChatEvent(folded, decodeChatEventPayload(encodeChatEventPayload(input), index + 1), 10),
		)
		const card = Option.getOrUndefined(
			Arr.findFirst(message?.parts ?? [], (part) => part._tag === "task"),
		)
		assert.strictEqual(card?._tag === "task" ? card.status : undefined, "error")
		const nested =
			card?._tag === "task" ? Arr.flatMap(card.messages, (child) => toolStates(child) ?? []) : []
		assert.deepStrictEqual(nested, ["output-stopped"])
	})

	it("stops them after a reload", () => {
		const message = historyMessageToUIMessage(
			new ChatMessage({
				id: "a1",
				role: "assistant",
				text: "",
				toolCalls: [new ChatToolCall({ id: "c1", name: "run_sql", input: {}, stopped: true })],
				createdAt: 10,
				startSeq: 1,
			}),
		)
		assert.deepStrictEqual(toolStates(message), ["output-stopped"])
	})
})
