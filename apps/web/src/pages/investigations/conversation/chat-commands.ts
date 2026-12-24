/** The chat's reads and writes, each answering with a `ChatMessage`. */
import { Command } from "effect/ui"
import { ChatApplyRequest } from "@maple/domain/http"
import { writeClipboard } from "@maple/ui/lib/clipboard"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { awaitHighlighter, isHighlighterReady } from "@maple/views/lib/highlight"
import { Array as Arr, Effect, Schedule, Schema, String as Str } from "effect"
import { parseMarkdownTexts } from "../../../kit/markdown"
import { saveFile } from "../../../kit/save-file"
import { MapleAiClient, MapleSyncHttpClient } from "../../../platform/api-clients"
import { abortTurn, loadHistory, missedFailure, postMessage } from "./chat-api"
import { ChatMessage } from "./chat-model"
import { highlightDocuments } from "./code-highlight"
import { historyMessageToUIMessage } from "./fold"

export class LoadChatHistory extends Command.Service<LoadChatHistory>()("chat/LoadHistory", {
	/** `lastSeq` is the last event this device heard; `null` before it read the thread. */
	args: { sessionId: Schema.String, generation: Schema.Number, lastSeq: Schema.NullOr(Schema.Number) },
	success: ChatMessage,
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			Effect.service(MapleSyncHttpClient),
			(client) =>
				({ sessionId, generation, lastSeq }) =>
					loadHistory(sessionId).pipe(
						Effect.flatMap((history) =>
							Effect.map(missedFailure(sessionId, lastSeq, history), (failure) => ({
								history,
								failure,
							})),
						),
						Effect.provideService(MapleSyncHttpClient, client),
						Effect.match({
							onSuccess: ({ history, failure }) =>
								ChatMessage.SucceededLoadHistory({
									generation,
									history: {
										messages: Arr.map(history.messages, historyMessageToUIMessage),
										cursor: history.cursor,
										running: history.running,
										failure,
									},
								}),
							onFailure: (error) =>
								ChatMessage.FailedLoadHistory({ generation, error: error.message }),
						}),
					),
		),
	)
}

export class PostChatMessage extends Command.Service<PostChatMessage>()("chat/PostMessage", {
	args: {
		sessionId: Schema.String,
		generation: Schema.Number,
		localId: Schema.String,
		text: Schema.String,
	},
	success: ChatMessage,
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			Effect.service(MapleSyncHttpClient),
			(client) =>
				({ sessionId, generation, localId, text }) =>
					postMessage(sessionId, text).pipe(
						Effect.provideService(MapleSyncHttpClient, client),
						Effect.match({
							onSuccess: (sent) =>
								ChatMessage.SucceededPostMessage({
									generation,
									localId,
									cursor: sent.cursor,
									messageId: sent.messageId,
								}),
							onFailure: (error) =>
								ChatMessage.FailedPostMessage({
									generation,
									localId,
									text,
									error: error.message,
								}),
						}),
					),
		),
	)
}

/** The stream carries the actual turn-end. Report any refusal to the user. */
export class AbortChatTurn extends Command.Service<AbortChatTurn>()("chat/AbortTurn", {
	args: { sessionId: Schema.String, messageId: Schema.NullOr(Schema.String), generation: Schema.Number },
	success: ChatMessage,
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			Effect.service(MapleSyncHttpClient),
			(client) =>
				({ sessionId, messageId, generation }) =>
					abortTurn(sessionId, messageId).pipe(
						Effect.provideService(MapleSyncHttpClient, client),
						Effect.match({
							onSuccess: () => ChatMessage.CompletedAbort({ generation, error: null }),
							onFailure: (error) =>
								ChatMessage.CompletedAbort({ generation, error: error.message }),
						}),
					),
		),
	)
}

/** A failed highlighter chunk load is tried again twice, so one network blip does not leave fences plain. */
const loadHighlighter = awaitHighlighter.pipe(
	Effect.repeat({ until: () => isHighlighterReady(), times: 2, schedule: Schedule.spaced("1 second") }),
)

/**
 * Also waits for the highlighter and colours the parsed fences here, off the update. `known` are
 * the fences the model already holds colours for, which are not tokenized again.
 */
export const ParseChatMarkdown = Command.make(
	"ParseChatMarkdown",
	{ args: { texts: Schema.Array(Schema.String), known: Schema.Array(Schema.String) } },
	({ texts, known }) =>
		Effect.zipWith(parseMarkdownTexts(texts), loadHighlighter, (parsed) => parsed, {
			concurrent: true,
		}).pipe(
			Effect.flatMap((parsed) =>
				Effect.map(
					highlightDocuments(
						Arr.map(parsed, (entry) => entry.document),
						new Set(known),
					),
					(highlights) => ChatMessage.CompletedParseMarkdown({ parsed, highlights }),
				),
			),
		),
)

/** Streamdown's file names: `file.<ext>` by the fence's language. */
const EXTENSIONS = new Map([
	["typescript", "ts"],
	["ts", "ts"],
	["javascript", "js"],
	["js", "js"],
	["python", "py"],
	["py", "py"],
	["bash", "sh"],
	["shell", "sh"],
	["sh", "sh"],
	["yaml", "yaml"],
	["yml", "yml"],
	["json", "json"],
	["sql", "sql"],
	["go", "go"],
	["rust", "rs"],
	["markdown", "md"],
])

export const CopyChatCode = Command.make("CopyChatCode", { args: { code: Schema.String } }, ({ code }) =>
	Effect.map(writeClipboard(code), (isCopied) => ChatMessage.CompletedCopyCode({ isCopied })),
)

/** Saves the fence as a file; issued with `Command.asNoop`. */
export const DownloadChatCode = Command.make(
	"DownloadChatCode",
	{ args: { code: Schema.String, language: Schema.String } },
	({ code, language }) =>
		saveFile(`file.${EXTENSIONS.get(Str.toLowerCase(language)) ?? "txt"}`, code, "text/plain"),
)

/** The session runs (or declines) the proposal. */
export class DecideChatApproval extends Command.Service<DecideChatApproval>()("chat/DecideApproval", {
	args: {
		sessionId: Schema.String,
		toolCallId: Schema.String,
		tool: Schema.String,
		decision: Schema.Literals(["approve", "deny"]),
	},
	success: ChatMessage,
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			Effect.service(MapleAiClient),
			(client) =>
				({ sessionId, toolCallId, tool, decision }) =>
					client.chat
						.apply({ payload: new ChatApplyRequest({ sessionId, toolCallId, decision }) })
						.pipe(
							Effect.match({
								onSuccess: (response) =>
									ChatMessage.SucceededDecideApproval({
										toolCallId,
										tool,
										decision,
										isError: response.isError === true,
										content: response.content,
									}),
								onFailure: (error) =>
									ChatMessage.FailedDecideApproval({
										toolCallId,
										tool,
										decision,
										reason: toLoadFailure(error).message,
										isOutdated:
											error._tag === "@maple/http/errors/ChatToolNotApplicableError",
									}),
							}),
						),
		),
	)
}

/** Every chat write's Layer, for the page that hosts the chat. */
export const chatCommandLayers = [
	LoadChatHistory.layer,
	PostChatMessage.layer,
	AbortChatTurn.layer,
	DecideChatApproval.layer,
] as const
