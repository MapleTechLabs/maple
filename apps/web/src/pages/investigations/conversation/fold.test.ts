import {
	ChatMessage,
	ChatToolCall,
	decodeChatEventPayload,
	encodeChatEventPayload,
	type ChatEventInput,
} from "@maple/domain/chat-session"
import { assert, it } from "vitest"
import { applyChatEvent, historyMessageToUIMessage, resumeStreamingText } from "./fold"
import type { UIMessage } from "./ui-message"
import { Array as Arr, Option } from "effect"

const toolStates = (message: UIMessage | undefined) =>
	Option.getOrUndefined(
		Option.map(Option.fromUndefinedOr(message), (message) =>
			Arr.flatMap(message.parts, (part) => (part._tag === "dynamic-tool" ? [part.state] : [])),
		),
	)

it("a turn that ends with calls unsettled", () => {
	{
		// stops a sub-agent's unsettled calls when the sub-agent's own turn ends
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
	}
	{
		// stops them after a reload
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
	}
})

it("a thread reopened mid-delegation continues the sub-agent's saved sentence", () => {
	const task = { id: "t1", agent: "pr-review-worker", parentMessageId: "a1" }
	const saved = resumeStreamingText(
		historyMessageToUIMessage(
			new ChatMessage({
				id: "a1",
				role: "assistant",
				text: "",
				toolCalls: [
					new ChatToolCall({
						id: "t1",
						name: "task_pr-review-worker",
						input: {},
						task: {
							id: "t1",
							agent: "pr-review-worker",
							status: "running",
							messages: [
								{ id: "s1", role: "assistant", text: "Hello ", toolCalls: [], createdAt: 10 },
							],
						},
					}),
				],
				createdAt: 10,
				startSeq: 1,
			}),
		),
	)
	const textsAfter = (inputs: ReadonlyArray<ChatEventInput>) => {
		const [message] = Arr.reduce<ChatEventInput, ReadonlyArray<UIMessage>>(
			inputs,
			[saved],
			(folded, input, index) =>
				applyChatEvent(folded, decodeChatEventPayload(encodeChatEventPayload(input), index + 1), 10),
		)
		return Arr.flatMap(message?.parts ?? [], (part) =>
			part._tag === "task"
				? Arr.flatMap(part.messages, (child) =>
						Arr.flatMap(child.parts, (leaf) => (leaf._tag === "text" ? [leaf.text] : [])),
					)
				: [],
		)
	}
	const more: ChatEventInput = { type: "text-delta", messageId: "s1", text: "world", task }
	assert.deepStrictEqual(textsAfter([more]), ["Hello world"])
	// A retried attempt takes back all it wrote, the saved part too.
	const retry: ChatEventInput = {
		type: "turn-retry",
		messageId: "s1",
		attempt: 2,
		retractChars: 11,
		reason: "overloaded",
		delayMs: 0,
		task,
	}
	assert.deepStrictEqual(textsAfter([more, retry]), [])
})
