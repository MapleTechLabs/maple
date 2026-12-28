/** `chatUpdate`: one chat message folded into the chat's Model, as the Foldkit chat's update. */
import { Command } from "effect/ui"
import { type ChatEvent, endsChatStream } from "@maple/domain/chat-session"
import { Number as Num, Array as Arr, Option, Record as Rec, Result, String as Str } from "effect"
import { copiedTitle, copyFailedTitle } from "../../../kit/clipboard"
import {
	AbortChatTurn,
	CopyChatCode,
	DecideChatApproval,
	DownloadChatCode,
	LoadChatHistory,
	PostChatMessage,
} from "./chat-commands"
import { TURN_FAILED_MESSAGE, TURN_IN_FLIGHT_MESSAGE } from "./chat-api"
import { ChatMessage, type ChatModel, isLoading } from "./chat-model"
import {
	type ChatStep,
	type ChatToast,
	chatInitModel,
	followThread,
	stepChart,
	stepOf,
	toggle,
	without,
} from "./chat-update"
import { applyChatEvent, finalizeStreamingText, resumeStreamingText, taskOf } from "./fold"
import { findDiagnosisMessageId } from "./transcript-rows"
import { updateMinimap } from "./turn-minimap"
import { TextPart, type UIMessage } from "./ui-message"
import type { ReadOnly } from "./chat-model"

/** The chat on entry: its history is read first. */
export const chatInit = (sessionId: string, readOnly: ReadOnly = null): ChatStep =>
	stepOf(chatInitModel(sessionId, readOnly), {
		commands: [LoadChatHistory.make({ sessionId, generation: 1, lastSeq: null })],
	})

/** Reads the saved thread again: it holds the reply this device missed, and says if one still runs. */
const reload = (model: ChatModel, toast?: ChatToast): ChatStep => {
	const generation = Num.increment(model.generation)
	return stepOf(
		{
			...model,
			stream: null,
			status: "ready",
			error: null,
			historyReady: false,
			historyError: null,
			generation,
		},
		{
			commands: [
				LoadChatHistory.make({ sessionId: model.sessionId, generation, lastSeq: model.lastSeq }),
			],
			toast: toast ?? null,
		},
	)
}

/** The id a sent message's bubble has until the server names it. */
const localIdOf = (generation: number): string => `local-${generation}`

/** What a user message says; the send's text is one text part. */
const textOf = (message: UIMessage): string =>
	Arr.join(
		Arr.filterMap(message.parts, (part) =>
			part._tag === "text" ? Result.succeed(part.text) : Result.failVoid,
		),
		"",
	)

/** The send was refused for the reply to this very message: its answer was lost, not the message. */
const wasDelivered = (failedSend: ChatModel["failedSend"], messages: ReadonlyArray<UIMessage>): boolean =>
	failedSend?.error === TURN_IN_FLIGHT_MESSAGE &&
	Option.exists(
		Arr.findLast(messages, (entry) => entry.role === "user"),
		(entry) => textOf(entry) === failedSend.message,
	)

/** The optimistic bubble, `submitted` and the POST; nothing while a turn runs. */
const send = (model: ChatModel, text: string): ChatStep => {
	const trimmed = Str.trim(text)
	if (trimmed === "" || !model.historyReady || isLoading(model) || model.readOnly !== null)
		return stepOf(model)
	const generation = Num.increment(model.generation)
	const localId = localIdOf(generation)
	return stepOf(
		{
			...model,
			messages: [
				...model.messages,
				{ id: localId, role: "user", parts: [TextPart.make({ text: trimmed, state: "done" })] },
			],
			status: "submitted",
			error: null,
			isCutShort: false,
			failedSend: null,
			generation,
			sendGeneration: generation,
		},
		{
			commands: [
				PostChatMessage.make({ sessionId: model.sessionId, generation, localId, text: trimmed }),
			],
		},
	)
}

/** The turn on screen, everything since the last question, filed a diagnosis report. */
const hasReported = (messages: ReadonlyArray<UIMessage>): boolean =>
	findDiagnosisMessageId(Arr.takeWhile(Arr.reverse(messages), (entry) => entry.role !== "user")) !==
	undefined

/** Folds one event; a top-level `turn-start`/`turn-end` moves the composer status. */
const foldEvent = (model: ChatModel, event: ChatEvent, nowMs: number): ChatModel => {
	if (model.lastSeq !== null && event.seq <= model.lastSeq) return model
	const next = { ...model, lastSeq: event.seq, messages: applyChatEvent(model.messages, event, nowMs) }
	if (taskOf(event) !== undefined) return next
	if (event.type === "turn-start") return { ...next, status: "streaming" }
	if (event.type !== "turn-end" || !endsChatStream(event)) return next
	// Also the text a reload reopened that this turn never wrote to.
	const messages = Arr.map(next.messages, finalizeStreamingText)
	return event.reason === "error"
		? {
				...next,
				messages,
				status: "error",
				error: event.error ?? TURN_FAILED_MESSAGE,
				stream: null,
				isCutShort: false,
			}
		: {
				...next,
				messages,
				status: "ready",
				stream: null,
				// A pass that filed its report did what it was asked, however many steps it took.
				isCutShort: event.reason === "max-steps" && !hasReported(messages),
			}
}

const decide = (model: ChatModel, toolCallId: string, tool: string, decision: "approve" | "deny"): ChatStep =>
	model.decidingApprovals.includes(toolCallId)
		? stepOf(model)
		: stepOf(
				{ ...model, decidingApprovals: [...model.decidingApprovals, toolCallId] },
				{
					commands: [
						DecideChatApproval.make({ sessionId: model.sessionId, toolCallId, tool, decision }),
					],
				},
			)

const settleApproval = (model: ChatModel, toolCallId: string, outcome?: "applied" | "denied"): ChatModel => {
	const settled = { ...model, decidingApprovals: without(model.decidingApprovals, toolCallId) }
	return outcome === undefined
		? settled
		: { ...settled, resolvedApprovals: { ...settled.resolvedApprovals, [toolCallId]: outcome } }
}

/**
 * Reads the saved decision a card is still asking for. While a send has no answer yet, a reload would
 * drop its bubble or its reply: the next click reads it instead.
 */
const reloadDecided = (model: ChatModel, toast: ChatToast): ChatStep =>
	Arr.some(model.messages, (entry) => entry.id === localIdOf(model.sendGeneration))
		? stepOf(model, { toast })
		: reload(model, toast)

const step = (model: ChatModel, message: ChatMessage): ChatStep => {
	switch (message._tag) {
		case "SucceededLoadHistory": {
			if (message.generation !== model.generation) return stepOf(model)
			const { history, generation } = message
			const loaded: ChatModel = {
				...model,
				historyReady: true,
				historyError: null,
				messages: history.messages,
				lastSeq: history.cursor,
				failedSend: wasDelivered(model.failedSend, history.messages) ? null : model.failedSend,
				// No end was missed: what this device last heard still stands.
				isCutShort:
					!history.running &&
					(history.isCutShort === null
						? model.isCutShort
						: history.isCutShort && !hasReported(history.messages)),
			}
			// A turn already running when this device connected: resume its tail.
			return stepOf(
				history.running
					? {
							...loaded,
							messages: Arr.map(history.messages, (entry, index) =>
								Num.increment(index) === history.messages.length
									? resumeStreamingText(entry)
									: entry,
							),
							status: "streaming",
							stream: { generation, cursor: history.cursor },
						}
					: history.failure === null
						? loaded
						: { ...loaded, status: "error", error: history.failure },
			)
		}
		// Unknown, not empty: sends stay blocked until a retry reads it.
		case "FailedLoadHistory":
			return stepOf(
				message.generation === model.generation
					? {
							...model,
							messages: Arr.map(model.messages, finalizeStreamingText),
							historyError: message.error,
						}
					: model,
			)
		case "ClickedRetryHistory":
			return model.historyReady || model.historyError === null ? stepOf(model) : reload(model)
		case "SubmittedComposer":
		case "ClickedSuggestion":
		case "ClickedRetrySend":
			return send(model, message.text)
		case "ClickedContinue":
			return send(model, "Continue.")
		case "ClickedStop": {
			if (!isLoading(model)) return stepOf(model)
			const last = model.messages.at(-1)
			const messageId = last?.role === "assistant" ? last.id : null
			// Stay on the live tail until the server actually ends the turn. An
			// approval may require more authority to stop than this viewer has.
			const next: ChatModel =
				model.stream !== null
					? model
					: {
							...model,
							generation: Num.increment(model.generation),
							status: "ready",
							messages: Arr.map(model.messages, finalizeStreamingText),
						}
			return stepOf(next, {
				commands: [
					AbortChatTurn.make({
						sessionId: model.sessionId,
						messageId,
						generation: next.generation,
					}),
				],
			})
		}
		case "CompletedAbort":
			return message.error === null || message.generation !== model.generation
				? stepOf(model)
				: stepOf(model, { toast: { type: "error", title: message.error } })
		// A send outlives a Stop (the tail starts after the POST): its bubble still shown, it adopts the
		// cursor under a fresh generation so the server's `turn-end` settles the turn.
		case "SucceededPostMessage": {
			if (!Arr.some(model.messages, (entry) => entry.id === message.localId)) return stepOf(model)
			const tail =
				message.generation === model.generation ? message.generation : Num.increment(model.generation)
			const messages = Arr.map(model.messages, (entry) =>
				entry.id === message.localId ? { ...entry, id: message.messageId } : entry,
			)
			// Stopped and followed by a newer send: this answer only settles its own bubble.
			return message.generation !== model.sendGeneration
				? stepOf({ ...model, messages })
				: stepOf({
						...model,
						messages,
						generation: tail,
						stream: { generation: tail, cursor: message.cursor },
						lastSeq: message.cursor,
					})
		}
		case "FailedPostMessage": {
			if (!Arr.some(model.messages, (entry) => entry.id === message.localId)) return stepOf(model)
			const isSuperseded = message.generation !== model.sendGeneration
			const refused: ChatModel = {
				...model,
				status: isSuperseded ? model.status : "ready",
				messages: Arr.filter(model.messages, (entry) => entry.id !== message.localId),
				// A stopped send must not offer a retry that the newer send would block.
				failedSend: isSuperseded ? model.failedSend : { message: message.text, error: message.error },
			}
			// The reply in the way is someone else's, or one this device lost: show it.
			return !isSuperseded && message.error === TURN_IN_FLIGHT_MESSAGE
				? reload(refused)
				: stepOf(refused)
		}
		case "ReceivedChatEvents":
			return model.stream === null || model.stream.generation !== message.generation
				? stepOf(model)
				: stepOf(
						Arr.reduce(message.events, model, (acc, event) =>
							foldEvent(acc, event, message.nowMs),
						),
					)
		case "FailedChatStream": {
			if (model.stream === null || model.stream.generation !== message.generation) return stepOf(model)
			// The turn runs on without this device. A tail that brought nothing since the last reload
			// waits for the reader instead of reloading again.
			const isFirstLoss =
				message.generation === model.sendGeneration || (model.lastSeq ?? 0) > model.stream.cursor
			return isFirstLoss
				? reload(model)
				: stepOf({
						...model,
						messages: Arr.map(model.messages, finalizeStreamingText),
						status: "ready",
						stream: null,
						historyReady: false,
						historyError: message.message,
					})
		}
		case "ToggledPanel":
			return stepOf({ ...model, openPanels: toggle(model.openPanels, message.id) })
		case "CompletedParseMarkdown":
			return stepOf({
				...model,
				markdown: {
					...model.markdown,
					...Rec.fromEntries(
						Arr.map(message.parsed, ({ text, document }) => [text, { document, isStale: false }]),
					),
				},
				markdownPending: Arr.filter(
					model.markdownPending,
					(text) => !Arr.some(message.parsed, (entry) => entry.text === text),
				),
				highlights: { ...model.highlights, ...message.highlights },
			})
		case "ClickedCopyCode":
			return stepOf(model, { commands: [CopyChatCode.make({ code: message.code })] })
		case "CompletedCopyCode":
			return stepOf(model, {
				toast: message.isCopied
					? { type: "success", title: copiedTitle("Code") }
					: { type: "error", title: copyFailedTitle("Code") },
			})
		case "ClickedDownloadCode":
			return stepOf(model, {
				silent: [
					DownloadChatCode.make({ code: message.code, language: message.language }).pipe(
						Command.asNoop,
					),
				],
			})
		case "RequestedOpenTask":
			return stepOf({ ...model, openTask: message.toolCallId })
		case "RequestedCloseTask":
			return stepOf(model.openTask === message.toolCallId ? { ...model, openTask: null } : model)
		case "GotChartMessage":
			return stepOf(stepChart(model, message.id, message.message))
		case "ReportedMinimap":
			return stepOf({ ...model, minimap: updateMinimap(model.minimap, message.event) })
		case "ClickedApprove":
			return decide(model, message.toolCallId, message.tool, "approve")
		case "ClickedDeny":
			return decide(model, message.toolCallId, "", "deny")
		case "SucceededDecideApproval": {
			const { toolCallId, tool, decision } = message
			if (decision === "deny") return stepOf(settleApproval(model, toolCallId, "denied"))
			// The session starts the follow-up itself. Attach to the durable tail, including
			// any verification events that arrived before the approval response.
			if (tool === "investigate_probe")
				return reload(
					settleApproval(model, toolCallId, message.isError ? undefined : "applied"),
					message.isError
						? { type: "error", title: message.content || "Couldn't start the probe" }
						: { type: "success", title: "Probe approved. Checking for evidence." },
				)
			return message.isError
				? reloadDecided(settleApproval(model, toolCallId), {
						type: "error",
						title: message.content || `Couldn't apply ${tool}`,
					})
				: stepOf(settleApproval(model, toolCallId, "applied"), {
						toast: { type: "success", title: "Change applied" },
					})
		}
		case "FailedDecideApproval": {
			const toast: ChatToast = {
				type: "error",
				title:
					message.decision === "deny"
						? "Couldn't deny this change"
						: `Couldn't apply ${message.tool}`,
				description: message.reason,
			}
			const settled = settleApproval(model, message.toolCallId)
			return message.isOutdated ? reloadDecided(settled, toast) : stepOf(settled, { toast })
		}
	}
}

/** One chat message folded; the markdown cache and the chart flag follow the thread after it. */
export const chatUpdate = (model: ChatModel, message: ChatMessage): ChatStep =>
	followThread(step(model, message))

export { ChatMessage }
