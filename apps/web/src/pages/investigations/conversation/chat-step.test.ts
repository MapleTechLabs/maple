// The investigation conversation's update logic: history, sends, the live tail, stop, approvals.
import { ChatEvent } from "@maple/domain/chat-session"
import { Array as Arr, Effect, Schema } from "effect"
import { describe, expect, test } from "vitest"
import { parseMarkdownTexts } from "../../../kit/markdown"
import { TURN_IN_FLIGHT_MESSAGE } from "./chat-api"
import { ChatMessage as Message, type ChatModel } from "./chat-model"
import { chatInit, chatUpdate } from "./chat-step"
import { highlightKey } from "./code-highlight"
import { TextPart, ToolPart } from "./ui-message"
import type { ChatStep } from "./chat-update"

import { formatElapsed } from "./view-tool"

const decodeEvent = Schema.decodeUnknownSync(ChatEvent)
const NOW = Date.UTC(2026, 9, 1, 12)
const SESSION = "org_acme:default"

const step = (model: ChatModel, message: Message): ChatStep => chatUpdate(model, message)
const names = (commands: ReadonlyArray<{ readonly name: string }>) => Arr.map(commands, ({ name }) => name)

const history = (
	generation: number,
	cursor = 0,
	running = false,
	messages: ChatModel["messages"] = [],
	failure: string | null = null,
	isCutShort: boolean | null = null,
) => Message.SucceededLoadHistory({ generation, history: { messages, cursor, running, failure, isCutShort } })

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

test("chat conversation", () => {
	{
		// the accepted send opens the tail; its events stream the reply and the turn's end settles it
		const sending = step(ready(), Message.ClickedSuggestion({ text: "Health?" })).model
		const accepted = posted(sending, 0, "msg_user")
		expect.soft(accepted.messages[0]?.id).toBe("msg_user")
		expect.soft(accepted.stream).toEqual({ generation: sending.generation, cursor: 0 })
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
		expect.soft(streamed.status).toBe("streaming")
		const stop = step(streamed, Message.ClickedStop())
		expect(stop.commands[0]).toMatchObject({ args: { messageId: "msg_reply" } })
		const refused = step(
			stop.model,
			Message.CompletedAbort({ generation: streamed.generation, error: "Not permitted" }),
		)
		expect(refused.toast).toEqual({ type: "error", title: "Not permitted" })
		expect(refused.model.stream).toEqual(streamed.stream)
		expect(refused.model.status).toBe("streaming")
		expect
			.soft(Arr.map(streamed.messages[1]?.parts ?? [], (part) => part._tag))
			.toEqual(["dynamic-tool", "text"])
		const ended = step(
			streamed,
			events(sending.generation, [
				{ type: "turn-end", seq: 6, messageId: "msg_reply", reason: "stop" },
			]),
		).model
		expect.soft(ended.status).toBe("ready")
		expect.soft(ended.stream).toBeNull()
		expect
			.soft(ended.messages[1]?.parts[1])
			.toMatchObject({ _tag: "text", text: "All good.", state: "done" })
	}
	{
		// a send stopped and followed by another leaves the composer locked when its answer lands
		const sendingA = step(ready(), Message.ClickedSuggestion({ text: "A" })).model
		const stopped = step(sendingA, Message.ClickedStop()).model
		const sendingB = step(stopped, Message.ClickedSuggestion({ text: "B" })).model
		expect.soft(sendingB.status).toBe("submitted")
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
		expect.soft(refusedA.status).toBe("submitted")
		// No retry is offered under B, whose send would block it.
		expect.soft(refusedA.failedSend).toBeNull()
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
		expect.soft(acceptedA.stream).toBeNull()
		expect.soft(acceptedA.status).toBe("submitted")
		expect.soft(acceptedA.messages[0]?.id).toBe("a")
	}
	{
		// a lost stream reads the saved thread, which has the reply; a tail that keeps failing asks
		const sending = step(ready(), Message.ClickedSuggestion({ text: "Hi" })).model
		const accepted = posted(sending, 0, "u")
		const lost = step(
			accepted,
			Message.FailedChatStream({ generation: sending.generation, message: "Lost connection to chat." }),
		)
		expect.soft(names(lost.commands)).toEqual(["chat/LoadHistory"])
		expect.soft(lost.model.error).toBeNull()
		// a new thread's first reply is looked for from its start; the first read looks for none
		expect.soft(lost.commands[0]).toMatchObject({ args: { lastSeq: 0 } })
		expect.soft(chatInit(SESSION).commands[0]).toMatchObject({ args: { lastSeq: null } })
		const running = step(lost.model, history(lost.model.generation, 4, true)).model
		expect.soft(running.stream).toEqual({ generation: lost.model.generation, cursor: 4 })
		const lostAgain = Message.FailedChatStream({
			generation: running.generation,
			message: "Lost connection to chat.",
		})
		const silent = step(running, lostAgain)
		expect.soft(silent.commands).toEqual([])
		expect.soft(silent.model.historyError).toBe("Lost connection to chat.")
		expect
			.soft(names(step(silent.model, Message.ClickedRetryHistory()).commands))
			.toEqual(["chat/LoadHistory"])
		const heard = step(
			running,
			events(running.generation, [{ type: "text-delta", seq: 5, messageId: "r", text: "Fine" }]),
		).model
		expect.soft(names(step(heard, lostAgain).commands)).toEqual(["chat/LoadHistory"])
		const finished = step(lost.model, history(lost.model.generation, 9, false)).model
		expect.soft([finished.status, finished.stream, finished.historyReady]).toEqual(["ready", null, true])
		// a reply that failed while this device was away says so, and can be continued
		const died = step(lost.model, history(lost.model.generation, 9, false, [], "Model overloaded")).model
		expect.soft([died.status, died.error, died.stream]).toEqual(["error", "Model overloaded", null])
		expect.soft(names(step(died, Message.ClickedContinue()).commands)).toContain("chat/PostMessage")
	}
	{
		// a send refused because a reply runs elsewhere shows that reply and keeps the text to retry
		const sending = step(ready(), Message.ClickedSuggestion({ text: "Hi" })).model
		const refused = step(
			sending,
			Message.FailedPostMessage({
				generation: sending.generation,
				localId: `local-${sending.generation}`,
				text: "Hi",
				error: TURN_IN_FLIGHT_MESSAGE,
			}),
		)
		expect.soft(names(refused.commands)).toEqual(["chat/LoadHistory"])
		const joined = step(refused.model, history(refused.model.generation, 7, true)).model
		expect.soft(joined.status).toBe("streaming")
		expect.soft(joined.failedSend).toEqual({ message: "Hi", error: TURN_IN_FLIGHT_MESSAGE })
		// the reply is to this very message, whose answer was lost: it needs no second send
		const delivered = step(
			refused.model,
			history(refused.model.generation, 7, true, [
				{ id: "u1", role: "user", parts: [TextPart.make({ text: "Hi", state: "done" })] },
			]),
		).model
		expect.soft(delivered.failedSend).toBeNull()
		// a send that never arrived stays, though an earlier message says the same
		const lost = { ...refused.model, failedSend: { message: "Hi", error: "offline" } }
		const kept = step(
			lost,
			history(lost.generation, 7, true, [
				{ id: "u1", role: "user", parts: [TextPart.make({ text: "Hi", state: "done" })] },
			]),
		).model
		expect.soft(kept.failedSend).toEqual(lost.failedSend)
	}
	{
		// keeps the active stream between a superseded verification and its replacement
		const running = step(ready(), history(1, 5, true)).model
		const waiting = step(
			running,
			events(1, [
				{ type: "turn-end", seq: 6, messageId: "old", reason: "error", nextMessageId: "resumed" },
			]),
		).model
		expect(waiting.stream).toEqual(running.stream)
		expect(waiting.status).toBe("streaming")
		const done = step(
			waiting,
			events(1, [
				{ type: "turn-start", seq: 7, messageId: "resumed" },
				{ type: "text-delta", seq: 8, messageId: "resumed", text: "Evidence" },
				{ type: "turn-end", seq: 9, messageId: "resumed", reason: "stop" },
			]),
		).model
		expect(done.messages.at(-1)?.parts[0]).toMatchObject({ text: "Evidence", state: "done" })
		expect(done.status).toBe("ready")
		expect(done.stream).toBeNull()
	}
	{
		// a thread opened mid-reply continues the saved sentence instead of starting a second body
		const saved = [
			{
				id: "r",
				role: "assistant" as const,
				parts: [TextPart.make({ text: "The p95 ", state: "done" })],
			},
		]
		const opened = step(chatInit(SESSION).model, history(1, 5, true, saved)).model
		const more = step(
			opened,
			events(1, [
				{ type: "text-delta", seq: 6, messageId: "r", text: "doubled." },
				{ type: "turn-end", seq: 7, messageId: "r", reason: "stop" },
			]),
		).model
		expect(more.messages[0]?.parts).toMatchObject([{ text: "The p95 doubled.", state: "done" }])
		// a tail or a reload that fails leaves the sentence as it stands, not still being written
		const failed = Message.FailedChatStream({ generation: opened.generation, message: "Lost connection" })
		const silent = step(opened, failed).model
		expect.soft(silent.messages[0]?.parts).toMatchObject([{ text: "The p95 ", state: "done" }])
		const partial = step(
			opened,
			events(1, [{ type: "text-delta", seq: 6, messageId: "r", text: "doubled" }]),
		).model
		const reloading = step(partial, failed).model
		const unread = step(
			reloading,
			Message.FailedLoadHistory({ generation: reloading.generation, error: "Offline" }),
		).model
		expect(unread.messages[0]?.parts).toMatchObject([{ text: "The p95 doubled", state: "done" }])
	}
	{
		// probe approval joins the session follow-up without posting a second message
		const initial = step(ready(), history(ready().generation, 12, true)).model
		const streaming = step(
			initial,
			events(initial.generation, [
				{ type: "turn-start", seq: 13, messageId: "proposal" },
				{
					type: "tool-call",
					seq: 14,
					messageId: "proposal",
					callId: "probe",
					name: "investigate_probe",
					input: {},
					proposed: true,
				},
			]),
		).model
		const approve = (model: ChatModel) =>
			step(
				model,
				Message.SucceededDecideApproval({
					toolCallId: "probe",
					tool: "investigate_probe",
					decision: "approve",
					isError: false,
					content: "started",
				}),
			)
		const applied = approve(streaming)
		const disconnected = step(
			streaming,
			Message.FailedChatStream({ generation: streaming.generation, message: "Lost connection" }),
		).model
		expect(disconnected.historyReady).toBe(false)
		expect(names(approve(disconnected).commands)).toEqual(["chat/LoadHistory"])
		expect(applied.model.stream).toBeNull()
		expect(step(applied.model, history(applied.model.generation, 15, false)).model.status).toBe("ready")
		expect(names(applied.commands)).toEqual(["chat/LoadHistory"])
		const failed = step(
			applied.model,
			Message.FailedLoadHistory({ generation: applied.model.generation, error: "Offline" }),
		).model
		expect(failed.historyError).toBe("Offline")
		expect(failed.messages).toHaveLength(1)
		const retry = step(failed, Message.ClickedRetryHistory())
		expect(names(retry.commands)).toEqual(["chat/LoadHistory"])
		expect(retry.model.historyError).toBeNull()
		expect(step(retry.model, history(retry.model.generation, 16, true)).model.stream).toEqual({
			generation: retry.model.generation,
			cursor: 16,
		})
		const follow = step(applied.model, history(applied.model.generation, 15, true))
		expect(follow.model.stream).toEqual({ generation: applied.model.generation, cursor: 15 })
		expect(follow.model.status).toBe("streaming")
		const denied = step(
			ready(),
			Message.SucceededDecideApproval({
				toolCallId: "probe",
				tool: "investigate_probe",
				decision: "deny",
				isError: true,
				content: "declined",
			}),
		)
		expect(denied.commands).toEqual([])
	}
	{
		// approving a proposal applies it once and reports the outcome
		const deciding = step(
			ready(),
			Message.ClickedApprove({ toolCallId: "c4", tool: "update_alert_rule" }),
		)
		expect.soft(names(deciding.commands)).toEqual(["chat/DecideApproval"])
		expect
			.soft(
				step(deciding.model, Message.ClickedApprove({ toolCallId: "c4", tool: "update_alert_rule" }))
					.commands,
			)
			.toEqual([])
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
		expect.soft(applied.model.resolvedApprovals).toEqual({ c4: "applied" })
		expect.soft(applied.toast).toEqual({ type: "success", title: "Change applied" })
		// a change that ran and failed was decided: the saved thread takes the buttons away
		const broke = step(
			deciding.model,
			Message.SucceededDecideApproval({
				toolCallId: "c4",
				tool: "update_alert_rule",
				decision: "approve",
				isError: true,
				content: "No rule has that id",
			}),
		)
		expect.soft(broke.toast).toEqual({ type: "error", title: "No rule has that id" })
		expect.soft(names(broke.commands)).toEqual(["chat/LoadHistory"])
		// a refusal says why, and one a colleague caused shows what they decided
		const failed = {
			toolCallId: "c4",
			tool: "update_alert_rule",
			decision: "approve" as const,
			reason: "This change has already been decided.",
		}
		const outdated = step(deciding.model, Message.FailedDecideApproval({ ...failed, isOutdated: true }))
		expect.soft(outdated.toast?.description).toBe("This change has already been decided.")
		expect.soft(names(outdated.commands)).toEqual(["chat/LoadHistory"])
		// a send still without an answer keeps its bubble and its reply: nothing is read under it
		const sending = step(deciding.model, Message.ClickedSuggestion({ text: "Hi" })).model
		const during = step(sending, Message.FailedDecideApproval({ ...failed, isOutdated: true }))
		expect.soft(during.commands).toEqual([])
		expect.soft(during.model.generation).toBe(sending.generation)
		const refused = step(deciding.model, Message.FailedDecideApproval({ ...failed, isOutdated: false }))
		expect.soft(refused.commands).toEqual([])
		expect.soft(refused.model.decidingApprovals).toEqual([])
	}
})

test("a reply cut at the step limit says so until the next message", () => {
	const sending = step(ready(), Message.ClickedSuggestion({ text: "Why?" })).model
	const accepted = posted(sending, 0, "u")
	const ended = (reason: string, from = accepted) =>
		step(
			from,
			events(sending.generation, [
				{ type: "text-delta", seq: 1, messageId: "r", text: "Looking" },
				{ type: "turn-end", seq: 2, messageId: "r", reason },
			]),
		).model
	expect(ended("stop").isCutShort).toBe(false)
	const cut = ended("max-steps")
	expect(cut.isCutShort).toBe(true)
	// A later failure is what the notice must say.
	const failed = ended("error", { ...accepted, isCutShort: true })
	expect([failed.status, failed.isCutShort]).toEqual(["error", false])
	// A pass that filed its report is done; a report from before the question does not count.
	const report = ToolPart.make({
		toolCallId: "d",
		toolName: "submit_diagnosis",
		state: "output-available",
		input: {},
		output: {
			status: "diagnosis",
			report: {
				summary: "s",
				suspectedCause: "c",
				confidence: "high",
				affectedScope: "a",
				evidence: [],
				suggestedActions: [],
			},
		},
	})
	const filed = { id: "report", role: "assistant" as const, parts: [report] }
	expect(ended("max-steps", { ...accepted, messages: [...accepted.messages, filed] }).isCutShort).toBe(
		false,
	)
	expect(ended("max-steps", { ...accepted, messages: [filed, ...accepted.messages] }).isCutShort).toBe(true)
	const next = step(cut, Message.ClickedContinue())
	expect(names(next.commands)).toContain("chat/PostMessage")
	expect(next.model.isCutShort).toBe(false)

	// A lost connection reads the thread again: the notice follows how the missed turn ended.
	const lost = step(
		accepted,
		Message.FailedChatStream({ generation: accepted.generation, message: "Lost" }),
	)
	const reread = (isCutShort: boolean | null, running = false, from = lost.model) =>
		step(from, history(from.generation, 2, running, accepted.messages, null, isCutShort)).model.isCutShort
	expect(reread(true)).toBe(true)
	expect(reread(false)).toBe(false)
	expect(reread(null, false, { ...lost.model, isCutShort: true })).toBe(true)
	expect(reread(null, true, { ...lost.model, isCutShort: true })).toBe(false)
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
	test("the clock stays silent under two seconds, then counts seconds and minutes", () => {
		expect(formatElapsed(1)).toBe("")
		expect(formatElapsed(4)).toBe("4s")
		expect(formatElapsed(72)).toBe("1m 12s")
	})
})

test("copying a code block says whether it reached the clipboard", () => {
	const copying = step(ready(), Message.ClickedCopyCode({ code: "SELECT 1" }))
	expect(names(copying.commands)).toEqual(["CopyChatCode"])
	const copied = step(copying.model, Message.CompletedCopyCode({ isCopied: true }))
	expect(copied.toast).toEqual({ type: "success", title: "Code copied" })
	const refused = step(copying.model, Message.CompletedCopyCode({ isCopied: false }))
	expect(refused.toast).toEqual({ type: "error", title: "Couldn't copy code" })
})
