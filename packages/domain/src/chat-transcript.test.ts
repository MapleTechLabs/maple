/**
 * The fold under a *live* tail — the part `ChatSession.test.ts` cannot reach, since it drives the
 * same fold through a complete, replayed log. What the fold itself does with an event (deltas,
 * tool calls, nested sub-agents, retraction) is asserted there, against real SQLite.
 */
import { assert, describe, it } from "vitest"
import {
	ChatMessage,
	decodeChatEventPayload,
	encodeChatEventPayload,
	type ChatEvent,
	type ChatEventInput,
} from "./chat-session"
import { makeChatTranscript } from "./chat-transcript"
import { Array as Arr, Schema } from "effect"

/** Through the real codec, so the fold sees exactly what a stored or streamed event decodes to. */
const event = (seq: number, input: ChatEventInput): ChatEvent =>
	decodeChatEventPayload(encodeChatEventPayload(input), seq)

describe("makeChatTranscript", () => {
	it("grows the caller's own view of the transcript as the answer streams", () => {
		const transcript = makeChatTranscript()
		// Captured before any event lands: a reader holds this once and watches it fill.
		const view = transcript.messages

		transcript.add(event(1, { type: "user-message", id: "u1", text: "why is checkout slow?" }), 10)
		transcript.add(event(2, { type: "turn-start", messageId: "a1" }), 20)
		transcript.add(event(3, { type: "text-delta", messageId: "a1", text: "Check" }), 20)

		assert.lengthOf(view, 2)
		assert.equal(view[1]?.text, "Check")

		transcript.add(event(4, { type: "text-delta", messageId: "a1", text: "ing." }), 20)

		assert.lengthOf(view, 2)
		assert.equal(view[1]?.text, "Checking.")
		assert.equal(view[1]?.startSeq, 2)
	})

	it("ignores events a reconnect replays, and reports the cursor to resume from", () => {
		const transcript = makeChatTranscript()
		transcript.add(event(1, { type: "user-message", id: "u1", text: "hi" }), 10)
		transcript.add(event(2, { type: "turn-start", messageId: "a1" }), 10)
		transcript.add(event(3, { type: "text-delta", messageId: "a1", text: "once" }), 10)
		assert.equal(transcript.seq, 3)

		// `subscribe(cursor)` resends from the cursor, so a reader resuming from a stale one is
		// handed events it already folded. Re-applying them would double the text and duplicate
		// the user's message.
		transcript.add(event(1, { type: "user-message", id: "u1", text: "hi" }), 10)
		transcript.add(event(3, { type: "text-delta", messageId: "a1", text: "once" }), 10)

		assert.lengthOf(transcript.messages, 2)
		assert.equal(transcript.messages[1]?.text, "once")
		assert.equal(transcript.seq, 3)

		transcript.add(event(4, { type: "text-delta", messageId: "a1", text: " more" }), 10)
		assert.equal(transcript.messages[1]?.text, "once more")
		assert.equal(transcript.seq, 4)
	})

	it("keeps a proposal open over the gate's refusal an older log recorded as its result", () => {
		const transcript = makeChatTranscript()
		const refusal = "create_dashboard requires user approval and was not executed."
		transcript.add(event(1, { type: "turn-start", messageId: "a1" }), 10)
		transcript.add(
			event(2, {
				type: "tool-call",
				messageId: "a1",
				callId: "c1",
				name: "create_dashboard",
				input: {},
				proposed: true,
			}),
			10,
		)
		transcript.add(
			event(3, { type: "tool-result", messageId: "a1", callId: "c1", output: refusal, isError: true }),
			10,
		)
		assert.notProperty(transcript.messages[0]?.toolCalls[0], "output")

		transcript.add(
			event(4, {
				type: "tool-result",
				messageId: "a1",
				callId: "c1",
				output: "Declined by Ada.",
				isError: true,
			}),
			10,
		)
		assert.deepInclude(transcript.messages[0]?.toolCalls[0], {
			output: "Declined by Ada.",
			isError: true,
		})
	})
	it("settles what a stopped turn left running, but keeps a proposal open", () => {
		const transcript = makeChatTranscript()
		const ref = { id: "t1", agent: "pr-review-worker", parentMessageId: "a1" }
		const calls: ReadonlyArray<ChatEventInput> = [
			{ type: "turn-start", messageId: "a1" },
			{ type: "tool-call", messageId: "a1", callId: "c1", name: "run_sql", input: {} },
			{
				type: "tool-call",
				messageId: "a1",
				callId: "c2",
				name: "create_dashboard",
				input: {},
				proposed: true,
			},
			{ type: "tool-call", messageId: "a1", callId: "t1", name: "review_files", input: {} },
			{ type: "turn-start", messageId: "s1", task: ref },
			{
				type: "tool-call",
				messageId: "s1",
				callId: "s1c1",
				name: "pr_file_diff",
				input: {},
				task: ref,
			},
			{ type: "turn-end", messageId: "a1", reason: "aborted" },
		]
		Arr.forEach(calls, (input, index) => transcript.add(event(index + 1, input), 10))

		const [running, proposal, delegated] = transcript.messages[0]?.toolCalls ?? []
		assert.isTrue(running?.stopped)
		assert.notProperty(proposal, "stopped")
		assert.isTrue(delegated?.stopped)
		assert.equal(delegated?.task?.status, "aborted")
		assert.isTrue(delegated?.task?.messages[0]?.toolCalls[0]?.stopped)
	})

	it("preserves sub-agent startSeq and tool call fields identically across snapshot seeding", () => {
		const ref = { id: "t1", agent: "pr-review-worker", parentMessageId: "a1" }
		const prefix: ReadonlyArray<ChatEventInput> = [
			{ type: "user-message", id: "u1", text: "review this PR" },
			{ type: "turn-start", messageId: "a1" },
			{ type: "text-delta", messageId: "a1", text: "Delegating" },
			{ type: "tool-call", messageId: "a1", callId: "t1", name: "review_files", input: {} },
			{ type: "turn-start", messageId: "s1", task: ref },
			{ type: "text-delta", messageId: "s1", text: "Checking ", task: ref },
			{
				type: "tool-call",
				messageId: "s1",
				callId: "s1c1",
				name: "pr_file_diff",
				input: { path: "a.ts" },
				task: ref,
			},
		]
		const suffix: ReadonlyArray<ChatEventInput> = [
			{
				type: "tool-result",
				messageId: "s1",
				callId: "s1c1",
				output: "diff ok",
				task: ref,
			},
			{ type: "text-delta", messageId: "s1", text: "done.", task: ref },
			{ type: "turn-end", messageId: "s1", reason: "stop", task: ref },
			{ type: "tool-result", messageId: "a1", callId: "t1", output: "all good" },
			{ type: "turn-end", messageId: "a1", reason: "stop" },
		]

		const live = makeChatTranscript()
		Arr.forEach(prefix, (input, index) => live.add(event(index + 1, input), 10))

		const encodeJson = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown))
		const decodeMessages = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(ChatMessage)))
		const encoded = encodeJson(live.messages)
		const decoded = decodeMessages(encoded)
		const seeded = makeChatTranscript({ messages: decoded, lastSeq: live.seq })

		Arr.forEach(suffix, (input, index) => {
			const e = event(prefix.length + index + 1, input)
			live.add(e, 20)
			seeded.add(e, 20)
		})

		// Sub-agent message retains its exact opening seq (5), matching live fold identically.
		const liveSub = live.messages[1]?.toolCalls[0]?.task?.messages[0]
		const seededSub = seeded.messages[1]?.toolCalls[0]?.task?.messages[0]
		assert.strictEqual(liveSub?.startSeq, 5)
		assert.strictEqual(seededSub?.startSeq, 5)
		assert.deepStrictEqual(encodeJson(seeded.messages), encodeJson(live.messages))
	})

	it("preserves proposed and label on sub-agent tool calls across snapshot decode", () => {
		const ref = { id: "t1", agent: "remediator", parentMessageId: "a1" }
		const live = makeChatTranscript()
		const events: ReadonlyArray<ChatEventInput> = [
			{ type: "user-message", id: "u1", text: "fix the alert" },
			{ type: "turn-start", messageId: "a1" },
			{ type: "tool-call", messageId: "a1", callId: "t1", name: "task_remediator", input: {} },
			{ type: "turn-start", messageId: "s1", task: ref },
			{
				type: "tool-call",
				messageId: "s1",
				callId: "s1p1",
				name: "delete_rule",
				label: "Delete stale rule",
				input: { id: "rule-1" },
				proposed: true,
				task: ref,
			},
		]
		Arr.forEach(events, (input, index) => live.add(event(index + 1, input), 10))

		const encodeJson = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown))
		const decodeMessages = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(ChatMessage)))
		const decoded = decodeMessages(encodeJson(live.messages))
		const seeded = makeChatTranscript({ messages: decoded, lastSeq: live.seq })
		const restoredSubCall = seeded.messages[1]?.toolCalls[0]?.task?.messages[0]?.toolCalls[0]
		assert.strictEqual(restoredSubCall?.proposed, true)
		assert.strictEqual(restoredSubCall?.label, "Delete stale rule")
		assert.deepStrictEqual(JSON.parse(encodeJson(seeded.messages)), JSON.parse(encodeJson(live.messages)))
	})

	it("leaves legacy sub-agent startSeq undefined instead of inventing zero", () => {
		const decodeMessages = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(ChatMessage)))
		const legacy = decodeMessages(
			JSON.stringify([
				{
					id: "a1",
					role: "assistant",
					text: "",
					createdAt: 10,
					startSeq: 1,
					toolCalls: [
						{
							id: "t1",
							name: "task_helper",
							input: {},
							task: {
								id: "t1",
								agent: "helper",
								status: "completed",
								messages: [
									{
										id: "s1",
										role: "assistant",
										text: "done",
										toolCalls: [],
										createdAt: 10,
									},
								],
							},
						},
					],
				},
			]),
		)
		const seeded = makeChatTranscript({ messages: legacy, lastSeq: 3 })
		const sub = seeded.messages[0]?.toolCalls[0]?.task?.messages[0]
		assert.isUndefined(sub?.startSeq)
	})
})
