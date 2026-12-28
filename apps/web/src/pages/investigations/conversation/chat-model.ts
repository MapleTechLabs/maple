/**
 * The chat's state and messages: one investigation thread (history, the live tail, the composer,
 * approvals, markdown parses). The page holds the Model and folds the messages with `chatUpdate`,
 * as it does a chart's.
 */
import { MarkdownDocument } from "@/kit/markdown-document"
import { UiSchema } from "effect/ui"
import { ChatEvent } from "@maple/domain/chat-session"
import * as Chart from "@maple/views/charts/chart"
import { Schema } from "effect"
import { ParsedMarkdown } from "../../../kit/markdown"
import { HighlightedCode } from "./code-highlight"
import { MinimapState } from "./turn-minimap"
import { MinimapEvent } from "./turn-minimap-mount"
import { ChatStatus, UIMessage } from "./ui-message"

/** Why the thread cannot be replied to; `null` is a normal, writable conversation. */
export const ReadOnly = Schema.NullOr(Schema.Literals(["resolved", "transcript"]))
export type ReadOnly = typeof ReadOnly.Type

/** The live tail: `generation` names it so a superseded tail's events are dropped. */
export const ActiveStream = Schema.Struct({ generation: Schema.Number, cursor: Schema.Number })

/** A send that never reached the server; `message` is the raw text, retried as typed. */
export const FailedSend = Schema.Struct({ message: Schema.String, error: Schema.String })

export const ChatModel = Schema.Struct({
	/** `<orgId>:inv-<investigation id>`. */
	sessionId: Schema.String,
	readOnly: ReadOnly,
	/** False until the durable history has been read. */
	historyReady: Schema.Boolean,
	/** The history could not be read: the thread is unknown, not empty, until a retry reads it. */
	historyError: Schema.NullOr(Schema.String),
	messages: Schema.Array(UIMessage),
	status: ChatStatus,
	error: Schema.NullOr(Schema.String),
	/** The last reply ran out of steps before it had an answer. */
	isCutShort: Schema.Boolean,
	failedSend: Schema.NullOr(FailedSend),
	stream: Schema.NullOr(ActiveStream),
	/** Bumped by every send, stop and history load: results for an older one are stale. */
	generation: Schema.Number,
	/** The latest send's generation: an older send's answer must not settle the composer. */
	sendGeneration: Schema.Number,
	/** The last folded event's seq; a reconnected tail never folds an event twice. */
	lastSeq: Schema.NullOr(Schema.Number),
	/** Expanded tool rows and groups, by id. */
	openPanels: Schema.Array(Schema.String),
	resolvedApprovals: Schema.Record(Schema.String, Schema.Literals(["applied", "denied"])),
	/** Approvals with a decision in flight. */
	decidingApprovals: Schema.Array(Schema.String),
	/** ```chart fences: each plot's interaction state, by the fence's source. */
	charts: Schema.Record(Schema.String, Chart.Model),
	/** A chart fence appeared: the page reads the plotting runtime and the chart colours. */
	hasCharts: Schema.Boolean,
	minimap: MinimapState,
	/** Highlighted tokens by fence (`highlightKey`). */
	highlights: Schema.Record(Schema.String, HighlightedCode),
	/** The sub-agent run whose sheet is open. */
	openTask: Schema.NullOr(Schema.String),
	/** Parses of the bodies on screen; `isStale` holds an earlier version's parse until its own lands. */
	markdown: Schema.Record(
		Schema.String,
		Schema.Struct({ document: Schema.NullOr(MarkdownDocument), isStale: Schema.Boolean }),
	),
	/** Texts with a parse in flight; a streaming body extending one waits for it. */
	markdownPending: Schema.Array(Schema.String),
})
export type ChatModel = typeof ChatModel.Type

export const History = Schema.Struct({
	messages: Schema.Array(UIMessage),
	cursor: Schema.Number,
	running: Schema.Boolean,
	/** Why the turn this device lost failed, if it did. */
	failure: Schema.NullOr(Schema.String),
	/** Whether that turn stopped at the step limit; null when this device lost no turn's end. */
	isCutShort: Schema.NullOr(Schema.Boolean),
})
export type History = typeof History.Type

const Decision = Schema.Literals(["approve", "deny"])

export const ChatMessage = UiSchema.TaggedEnum({
	SucceededLoadHistory: { generation: Schema.Number, history: History },
	FailedLoadHistory: { generation: Schema.Number, error: Schema.String },
	ClickedRetryHistory: {},
	/** The composer's submit (the button, or Enter in the textarea), with what it held. */
	SubmittedComposer: { text: Schema.String },
	ClickedSuggestion: { text: Schema.String },
	ClickedRetrySend: { text: Schema.String },
	ClickedContinue: {},
	ClickedStop: {},
	CompletedAbort: { generation: Schema.Number, error: Schema.NullOr(Schema.String) },
	SucceededPostMessage: {
		generation: Schema.Number,
		localId: Schema.String,
		cursor: Schema.Number,
		messageId: Schema.String,
	},
	FailedPostMessage: {
		generation: Schema.Number,
		localId: Schema.String,
		text: Schema.String,
		error: Schema.String,
	},
	ReceivedChatEvents: { generation: Schema.Number, events: Schema.Array(ChatEvent), nowMs: Schema.Number },
	FailedChatStream: { generation: Schema.Number, message: Schema.String },
	ToggledPanel: { id: Schema.String },
	/** The parses and their fences' tokens (`highlightKey`), coloured by the parse Command. */
	CompletedParseMarkdown: {
		parsed: Schema.Array(ParsedMarkdown),
		highlights: Schema.Record(Schema.String, HighlightedCode),
	},
	ClickedCopyCode: { code: Schema.String },
	CompletedCopyCode: { isCopied: Schema.Boolean },
	ClickedDownloadCode: { code: Schema.String, language: Schema.String },
	RequestedOpenTask: { toolCallId: Schema.String },
	RequestedCloseTask: { toolCallId: Schema.String },
	GotChartMessage: { id: Schema.String, message: Chart.Message },
	ReportedMinimap: { event: MinimapEvent },
	ClickedApprove: { toolCallId: Schema.String, tool: Schema.String },
	ClickedDeny: { toolCallId: Schema.String },
	SucceededDecideApproval: {
		toolCallId: Schema.String,
		tool: Schema.String,
		decision: Decision,
		isError: Schema.Boolean,
		content: Schema.String,
	},
	FailedDecideApproval: {
		toolCallId: Schema.String,
		tool: Schema.String,
		decision: Decision,
		reason: Schema.String,
		/** The thread moved on: somebody else decided it, or a turn is running. */
		isOutdated: Schema.Boolean,
	},
})
export type ChatMessage = typeof ChatMessage.Type

export const isLoading = (model: ChatModel): boolean =>
	model.status === "submitted" || model.status === "streaming"
