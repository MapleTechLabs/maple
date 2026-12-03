// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The investigation conversation's update logic: history, sends, the live tail, stop, approvals.
import { ChatEvent } from "@maple/domain/chat-session"
import { Array as Arr, Effect, Option, Order, Record as Rec, Schema } from "effect"
import { describe, expect, test } from "vitest"
import { parseMarkdownTexts } from "../../../model/kit/markdown"
import { TURN_IN_FLIGHT_MESSAGE } from "./chat-api"
import { ChatMessage as Message, type ChatModel } from "./chat-model"
import { chatInit, chatUpdate } from "./chat-step"
import { highlightKey } from "./code-highlight"
import type { ChatStep } from "./chat-update"
import { TextPart } from "./ui-message"
import { formatElapsed } from "./view-tool"

const decodeEvent = Schema.decodeUnknownSync(ChatEvent)
const NOW = Date.UTC(2026, 9, 1, 12)
const SESSION = "org_acme:default"

const step = (model: ChatModel, message: Message): ChatStep => chatUpdate(model, message)
const names = (commands: ReadonlyArray<{ readonly name: string }>) => Arr.map(commands, ({ name }) => name)
const argsOf = (found: ChatStep, name: string) =>
	Option.getOrUndefined(
		Option.map(
			Arr.findFirst(found.commands, (command) => command.name === name),
			(command) => ("args" in command ? command.args : undefined),
		),
	)

const history = (generation: number, cursor = 0, running = false, messages: ChatModel["messages"] = []) =>
	Message.SucceededLoadHistory({ generation, history: { messages, cursor, running } })

/** History read, empty. */
const ready = (): ChatModel => step(chatInit(SESSION).model, history(1)).model

const events = (generation: number, raw: ReadonlyArray<Record<string, unknown>>) =>
	Message.ReceivedChatEvents({
		generation,
		events: Arr.map(raw, (event) => decodeEvent(event)),
		nowMs: NOW,
	})

const posted = (model: ChatModel, cursor: number, messageId: string) =>
	step(
		model,
		Message.SucceededPostMessage({
			generation: model.generation,
			localId: `local-${model.generation}`,
			cursor,
			messageId,
		}),
	).model

const earlier = {
	id: "m1",
	role: "user" as const,
	parts: [TextPart.make({ text: "Earlier", state: "done" })],
}

describe("chat conversation", () => {
	test("entry reads the durable history; a stale answer is dropped", () => {
		const entered = chatInit(SESSION)
		expect(names(entered.commands)).toEqual(["chat/LoadHistory"])
		expect(step(entered.model, history(0)).model.historyReady).toBe(false)
	})

	test("a turn still running when the history is read resumes its live tail from the cursor", () => {
		const resumed = step(chatInit(SESSION).model, history(1, 12, true)).model
		expect(resumed.status).toBe("streaming")
		expect(resumed.stream).toEqual({ generation: 1, cursor: 12 })
	})

	test("submitting posts the composer's text and shows it at once", () => {
		const sent = step(ready(), Message.SubmittedComposer({ text: "  Why is checkout slow?  " }))
		expect(sent.model.status).toBe("submitted")
		expect(Arr.map(sent.model.messages, (message) => message.role)).toEqual(["user"])
		expect(names(sent.commands)).toContain("chat/PostMessage")
	})

	test("nothing is sent while a turn runs (the in-flight guard is in update)", () => {
		const sending = step(ready(), Message.ClickedSuggestion({ text: "One" })).model
		const again = step(sending, Message.ClickedSuggestion({ text: "Two" }))
		expect(again.commands).toEqual([])
		expect(again.model.messages).toHaveLength(1)
	})

	test("the accepted send opens the tail; its events stream the reply and the turn's end settles it", () => {
		const sending = step(ready(), Message.ClickedSuggestion({ text: "Health?" })).model
		const accepted = posted(sending, 0, "msg_user")
		expect(accepted.messages[0]?.id).toBe("msg_user")
		expect(accepted.stream).toEqual({ generation: sending.generation, cursor: 0 })
		const streamed = step(
			accepted,
			events(sending.generation, [
				{ type: "turn-start", seq: 1, messageId: "msg_reply" },
				{
					type: "tool-call",
					seq: 2,
					messageId: "msg_reply",
					callId: "c1",
					name: "list_services",
					input: {},
				},
				{
					type: "tool-result",
					seq: 3,
					messageId: "msg_reply",
					callId: "c1",
					output: { text: "3 services" },
				},
				{ type: "text-delta", seq: 4, messageId: "msg_reply", text: "All " },
				{ type: "text-delta", seq: 5, messageId: "msg_reply", text: "good." },
			]),
		).model
		expect(streamed.status).toBe("streaming")
		expect(Arr.map(streamed.messages[1]?.parts ?? [], (part) => part._tag)).toEqual([
			"dynamic-tool",
			"text",
		])
		const ended = step(
			streamed,
			events(sending.generation, [
				{ type: "turn-end", seq: 6, messageId: "msg_reply", reason: "stop" },
			]),
		).model
		expect(ended.status).toBe("ready")
		expect(ended.stream).toBeNull()
		expect(ended.messages[1]?.parts[1]).toMatchObject({ _tag: "text", text: "All good.", state: "done" })
	})

	test("an event folded already (a reconnected tail replays from its cursor) is not folded twice", () => {
		const sending = step(ready(), Message.ClickedSuggestion({ text: "Hi" })).model
		const accepted = posted(sending, 0, "u")
		const delta = [{ type: "text-delta", seq: 1, messageId: "r", text: "Hello" }]
		const twice = step(
			step(accepted, events(sending.generation, delta)).model,
			events(sending.generation, delta),
		)
		expect(twice.model.messages[1]?.parts[0]).toMatchObject({ text: "Hello" })
	})

	test("a refused send drops its bubble and offers to try the same words again", () => {
		const sending = step(ready(), Message.ClickedSuggestion({ text: "Hi" })).model
		const refused = step(
			sending,
			Message.FailedPostMessage({
				generation: sending.generation,
				localId: `local-${sending.generation}`,
				text: "Hi",
				error: TURN_IN_FLIGHT_MESSAGE,
			}),
		).model
		expect(refused.messages).toEqual([])
		expect(refused.failedSend).toEqual({ message: "Hi", error: TURN_IN_FLIGHT_MESSAGE })
		expect(refused.status).toBe("ready")
	})

	test("stop drops the tail, closes the streaming text and asks the session to abort", () => {
		const sending = step(ready(), Message.ClickedSuggestion({ text: "Hi" })).model
		const stopped = step(sending, Message.ClickedStop())
		expect(stopped.model.status).toBe("ready")
		expect(stopped.model.stream).toBeNull()
		expect(names(stopped.silent)).toEqual(["chat/AbortTurn"])
		const late = step(
			stopped.model,
			events(sending.generation, [{ type: "text-delta", seq: 1, messageId: "r", text: "late" }]),
		)
		expect(late.model.messages).toHaveLength(1)
	})

	test("a send stopped before its POST answered still tails the turn, so the server's turn-end settles it", () => {
		const sending = step(ready(), Message.ClickedSuggestion({ text: "Hi" })).model
		const stopped = step(sending, Message.ClickedStop()).model
		const accepted = step(
			stopped,
			Message.SucceededPostMessage({
				generation: sending.generation,
				localId: `local-${sending.generation}`,
				cursor: 3,
				messageId: "u",
			}),
		).model
		expect(accepted.stream).toEqual({ generation: accepted.generation, cursor: 3 })
		expect(accepted.messages[0]?.id).toBe("u")
		const reply = step(
			accepted,
			events(accepted.generation, [
				{ type: "turn-start", seq: 4, messageId: "r" },
				{ type: "text-delta", seq: 5, messageId: "r", text: "Hello" },
			]),
		).model
		expect(reply.status).toBe("streaming")
		const ended = step(
			reply,
			events(accepted.generation, [{ type: "turn-end", seq: 6, messageId: "r", reason: "stop" }]),
		).model
		expect(ended.status).toBe("ready")
		expect(ended.messages[1]?.parts[0]).toMatchObject({ text: "Hello" })
	})

	test("a send stopped and followed by another leaves the composer locked when its answer lands", () => {
		const sendingA = step(ready(), Message.ClickedSuggestion({ text: "A" })).model
		const stopped = step(sendingA, Message.ClickedStop()).model
		const sendingB = step(stopped, Message.ClickedSuggestion({ text: "B" })).model
		expect(sendingB.status).toBe("submitted")
		const localId = `local-${sendingA.generation}`
		const refusedA = step(
			sendingB,
			Message.FailedPostMessage({
				generation: sendingA.generation,
				localId,
				text: "A",
				error: TURN_IN_FLIGHT_MESSAGE,
			}),
		).model
		expect(refusedA.status).toBe("submitted")
		// No retry is offered under B, whose send would block it.
		expect(refusedA.failedSend).toBeNull()
		// A's own tail is not adopted, so its `turn-end` cannot settle B.
		const acceptedA = step(
			sendingB,
			Message.SucceededPostMessage({
				generation: sendingA.generation,
				localId,
				cursor: 3,
				messageId: "a",
			}),
		).model
		expect(acceptedA.stream).toBeNull()
		expect(acceptedA.status).toBe("submitted")
		expect(acceptedA.messages[0]?.id).toBe("a")
	})

	test("a lost stream surfaces as the turn's error", () => {
		const sending = step(ready(), Message.ClickedSuggestion({ text: "Hi" })).model
		const accepted = posted(sending, 0, "u")
		const lost = step(
			accepted,
			Message.FailedChatStream({ generation: sending.generation, message: "Lost connection to chat." }),
		).model
		expect(lost.status).toBe("error")
		expect(lost.error).toBe("Lost connection to chat.")
	})

	test("approving a proposal applies it once and reports the outcome", () => {
		const deciding = step(
			ready(),
			Message.ClickedApprove({ toolCallId: "c4", tool: "update_alert_rule" }),
		)
		expect(names(deciding.commands)).toEqual(["chat/DecideApproval"])
		expect(
			step(deciding.model, Message.ClickedApprove({ toolCallId: "c4", tool: "update_alert_rule" }))
				.commands,
		).toEqual([])
		const applied = step(
			deciding.model,
			Message.SucceededDecideApproval({
				toolCallId: "c4",
				tool: "update_alert_rule",
				decision: "approve",
				isError: false,
				content: "ok",
			}),
		)
		expect(applied.model.resolvedApprovals).toEqual({ c4: "applied" })
		expect(applied.toast).toEqual({ type: "success", title: "Change applied" })
	})

	test("a send before the history is read sends nothing, and the history still lands", () => {
		const early = step(chatInit(SESSION).model, Message.SubmittedComposer({ text: "Hi" }))
		expect(early.commands).toEqual([])
		const loaded = step(early.model, history(1, 3, false, [earlier])).model
		expect(Arr.map(loaded.messages, (message) => message.id)).toEqual(["m1"])
		expect(names(step(loaded, Message.SubmittedComposer({ text: "Hi" })).commands)).toContain(
			"chat/PostMessage",
		)
	})

	test("a failed history read is not an empty thread: nothing sends until a retry reads it", () => {
		const failed = step(
			chatInit(SESSION).model,
			Message.FailedLoadHistory({ generation: 1, error: "Service unavailable" }),
		).model
		expect(failed.historyError).toBe("Service unavailable")
		expect(failed.error).toBeNull()
		expect(step(failed, Message.ClickedSuggestion({ text: "Hi" })).commands).toEqual([])
		const retried = step(failed, Message.ClickedRetryHistory())
		expect(
			Arr.map(retried.commands, (command) => ("args" in command ? command.args : undefined)),
		).toEqual([{ sessionId: SESSION, generation: 2 }])
		const loaded = step(retried.model, history(2, 3, false, [earlier])).model
		expect(loaded.historyError).toBeNull()
		expect(names(step(loaded, Message.ClickedSuggestion({ text: "Hi" })).commands)).toContain(
			"chat/PostMessage",
		)
	})

	test("a streaming answer parses one version at a time, keeps the last parse on screen and only on-screen bodies", async () => {
		const sending = step(ready(), Message.ClickedSuggestion({ text: "Hi" })).model
		const accepted = posted(sending, 0, "u")
		const delta = (seq: number, text: string) =>
			events(sending.generation, [{ type: "text-delta", seq, messageId: "r", text }])
		const first = step(accepted, delta(1, "All "))
		expect(argsOf(first, "ParseChatMarkdown")).toEqual({ texts: ["All "], known: [] })
		const second = step(first.model, delta(2, "good"))
		expect(names(second.commands)).not.toContain("ParseChatMarkdown")
		const parsed = await Effect.runPromise(parseMarkdownTexts(["Hi", "All "]))
		const landed = step(second.model, Message.CompletedParseMarkdown({ parsed, highlights: {} }))
		expect(argsOf(landed, "ParseChatMarkdown")).toEqual({ texts: ["All good"], known: [] })
		expect(Arr.sort(Rec.keys(landed.model.markdown), Order.String)).toEqual(["All good", "Hi"])
		expect(landed.model.markdown["All good"]).toEqual({ document: parsed[1]?.document, isStale: true })
	})
})

describe("chat fence colours", () => {
	test("a streamed fence is not coloured by the update; the parse's colours land with its answer", async () => {
		const answer = "```ts\nconst x = 1\n```"
		const sending = step(ready(), Message.ClickedSuggestion({ text: "Hi" })).model
		const accepted = posted(sending, 0, "u")
		const streamed = step(
			accepted,
			events(sending.generation, [{ type: "text-delta", seq: 1, messageId: "r", text: answer }]),
		)
		expect(streamed.model.highlights).toEqual({})
		const parsed = await Effect.runPromise(parseMarkdownTexts(["Hi", answer]))
		const tokens = { lines: [[{ content: "const x = 1", slot: "keyword" }]] }
		const landed = step(
			streamed.model,
			Message.CompletedParseMarkdown({
				parsed,
				highlights: { [highlightKey("ts", "const x = 1")]: tokens },
			}),
		)
		expect(landed.model.highlights).toEqual({ [highlightKey("ts", "const x = 1")]: tokens })
	})
})

describe("chat sub-agent sheets", () => {
	test("each row opens its own sheet; Close shuts it", () => {
		const opened = step(ready(), Message.RequestedOpenTask({ toolCallId: "t1" })).model
		expect(opened.openTask).toBe("t1")
		// Closing another row's sheet leaves this one open.
		expect(step(opened, Message.RequestedCloseTask({ toolCallId: "t0" })).model.openTask).toBe("t1")
		expect(step(opened, Message.RequestedCloseTask({ toolCallId: "t1" })).model.openTask).toBeNull()
	})

	test("the clock stays silent under two seconds, then counts seconds and minutes", () => {
		expect(formatElapsed(1)).toBe("")
		expect(formatElapsed(4)).toBe("4s")
		expect(formatElapsed(72)).toBe("1m 12s")
	})
})
