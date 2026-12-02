import { chartEnvHandlers } from "@maple/views/charts/chart-env"
import { chartFences } from "@maple/domain/chat-chart-spec"
import type { ChatEvent } from "@maple/domain/chat-session"
import { Result, Record as Rec, String as Str, Array as Arr } from "effect"
import { Command, type Update } from "foldkit"
import * as Chart from "@maple/views/charts/chart"
import { ChartRuntime, LoadChartRuntime } from "@maple/views/charts/chart-runtime"
import type { Resources } from "../../../platform/resources"
import * as CopyButton from "@maple/views/ui/copy-button"
import * as Dialog from "@maple/views/ui/dialog"
import { taskSheetId } from "./kit/view-task"
import { applyChatEvent, finalizeStreamingText, taskOf } from "../../../native/pages/investigations/conversation/fold"
import { transcriptMarkdown } from "../../../native/pages/investigations/conversation/rich-text"
import { initMinimap, updateMinimap } from "./kit/turn-minimap"
import { TextPart } from "../../../native/pages/investigations/conversation/ui-message"
import { isHighlighterReady } from "@maple/views/lib/highlight"
import { highlight, highlightedFences, highlightKey } from "../../../native/pages/investigations/conversation/code-highlight"
import {
	AbortTurn,
	CopyCode,
	DecideApproval,
	DownloadCode,
	LoadHistory,
	ParseMarkdown,
	PostMessage,
} from "./command"
import { Message, OutMessage } from "./message"
import { isLoading, type Model, type ReadOnly } from "./model"

export type Return = Update.ReturnWithOutMessage<Model, Message, OutMessage, Resources>
type Commands = ReadonlyArray<Command.Command<Message, never, Resources>>

const withCommands = (result: Return, commands: Commands): Return => ({
	...result,
	commands: [...(result.commands ?? []), ...commands],
})

type MarkdownEntry = Model["markdown"][string]

/** The longest parsed text an on-screen body extends: a streaming body's previous version. */
const parsedPrefix = (cache: Model["markdown"], text: string): MarkdownEntry | undefined =>
	Arr.reduce<[string, MarkdownEntry], [string, MarkdownEntry] | undefined>(
		Arr.filter(
			Rec.toEntries(cache),
			([key, entry]) => !entry.isStale && key !== text && Str.startsWith(key)(text),
		),
		undefined,
		(best, pair) => (best === undefined || pair[0].length > best[0].length ? pair : best),
	)?.[1]

/**
 * The cache keeps only the bodies on screen (a body still parsing shows its previous version's
 * parse), parses each missing one unless an earlier version is in flight, and colours its fences.
 */
const followMarkdown = (result: Return): Return => {
	const model = result.model
	const wanted = Arr.dedupe(transcriptMarkdown(model.messages))
	const markdown = Rec.fromEntries(
		Arr.flatMap(wanted, (text) => {
			const own = model.markdown[text]
			if (own !== undefined && !own.isStale) return [[text, own]]
			const prefix = parsedPrefix(model.markdown, text)
			const shown = prefix === undefined ? own : { document: prefix.document, isStale: true }
			return shown === undefined ? [] : [[text, shown]]
		}),
	)
	const missing = Arr.filter(
		wanted,
		(text) =>
			(markdown[text]?.isStale ?? true) &&
			!Arr.some(model.markdownPending, (pending) => Str.startsWith(pending)(text)),
	)
	const fences = Arr.flatMap(Rec.values(markdown), ({ document }) =>
		document === null ? [] : highlightedFences(document.blocks),
	)
	const keys = new Set(Arr.map(fences, (fence) => highlightKey(fence.language, fence.code)))
	const highlights = Rec.fromEntries(Arr.filter(Rec.toEntries(model.highlights), ([key]) => keys.has(key)))
	const coloured = withHighlights(
		{ ...model, markdown, highlights, markdownPending: [...model.markdownPending, ...missing] },
		fences,
	)
	return withCommands(
		{ ...result, model: coloured },
		missing.length === 0 ? [] : [ParseMarkdown({ texts: missing })],
	)
}

/** A ```chart fence anywhere in the thread loads the plotting runtime, once. */
const followCharts = (result: Return): Return => {
	const model = result.model
	if (model.chartRuntime !== null) return result
	const hasChart = Arr.some(transcriptMarkdown(model.messages), (text) => chartFences(text).length > 0)
	return hasChart
		? withCommands({ ...result, model: { ...model, chartRuntime: ChartRuntime.Loading() } }, [
				LoadChartRuntime(),
			])
		: result
}

export const init = (sessionId: string, readOnly: ReadOnly = null): Return => ({
	model: {
		sessionId,
		readOnly,
		historyReady: false,
		historyError: null,
		messages: [],
		status: "ready",
		error: null,
		failedSend: null,
		stream: null,
		generation: 1,
		sendGeneration: 0,
		lastSeq: 0,
		draft: "",
		openPanels: [],
		copies: {},
		resolvedApprovals: {},
		decidingApprovals: [],
		charts: {},
		chartRuntime: null,
		themeColors: null,
		highlights: {},
		minimap: initMinimap(),
		taskSheets: {},
		markdown: {},
		markdownPending: [],
	},
	commands: [LoadHistory({ sessionId, generation: 1 })],
})

/** The optimistic bubble, `submitted` and the POST; nothing while a turn runs. */
const send = (model: Model, text: string): Return => {
	const trimmed = Str.trim(text)
	if (trimmed === "" || !model.historyReady || isLoading(model) || model.readOnly !== null) return { model }
	const generation = model.generation + 1
	const localId = `local-${generation}`
	return {
		model: {
			...model,
			messages: [
				...model.messages,
				{ id: localId, role: "user", parts: [TextPart.make({ text: trimmed, state: "done" })] },
			],
			status: "submitted",
			error: null,
			failedSend: null,
			generation,
			sendGeneration: generation,
		},
		commands: [PostMessage({ sessionId: model.sessionId, generation, localId, text: trimmed })],
	}
}

/** Folds one event; a top-level `turn-start`/`turn-end` moves the composer status. */
const foldEvent = (model: Model, event: ChatEvent, nowMs: number): Model => {
	if (event.seq <= model.lastSeq) return model
	const next = { ...model, lastSeq: event.seq, messages: applyChatEvent(model.messages, event, nowMs) }
	if (taskOf(event) !== undefined) return next
	if (event.type === "turn-start") return { ...next, status: "streaming" }
	if (event.type !== "turn-end") return next
	return event.reason === "error"
		? { ...next, status: "error", error: event.error ?? "The chat turn failed.", stream: null }
		: { ...next, status: "ready", stream: null }
}

/** Each fence not coloured yet, coloured. */
const withHighlights = (
	model: Model,
	fences: ReadonlyArray<{ readonly language: string; readonly code: string }>,
): Model => {
	// Plain tokens are not cached, so a parse after the highlighter loads colours these fences.
	const missing = Arr.filter(
		fences,
		(fence) => !(highlightKey(fence.language, fence.code) in model.highlights),
	)
	return missing.length === 0 || !isHighlighterReady()
		? model
		: {
				...model,
				highlights: {
					...model.highlights,
					...Rec.fromEntries(
						Arr.map(missing, (fence) => [
							highlightKey(fence.language, fence.code),
							highlight(fence.language, fence.code),
						]),
					),
				},
			}
}

const toggle = (ids: ReadonlyArray<string>, id: string): ReadonlyArray<string> =>
	ids.includes(id) ? Arr.filter(ids, (other) => other !== id) : [...ids, id]

const without = (ids: ReadonlyArray<string>, id: string): ReadonlyArray<string> =>
	Arr.filter(ids, (other) => other !== id)

const toast = (type: "success" | "error", title: string) => OutMessage.RequestedToast({ type, title })

const step = (model: Model, message: Message): Return =>
	Message.match<Return>(message, {
		CompletedLoadHistory: ({ generation, result }) => {
			if (generation !== model.generation) return { model }
			return Result.match(result, {
				onSuccess: (history) => {
					const loaded: Model = {
						...model,
						historyReady: true,
						historyError: null,
						messages: history.messages,
					}
					// A turn already running when this device connected: resume its tail.
					return history.running
						? {
								model: {
									...loaded,
									status: "streaming",
									stream: { generation, cursor: history.cursor },
									lastSeq: history.cursor,
								},
							}
						: { model: loaded }
				},
				// Unknown, not empty: sends stay blocked until a retry reads it.
				onFailure: (error) => ({ model: { ...model, historyError: error } }),
			})
		},
		ClickedRetryHistory: () =>
			model.historyReady || model.historyError === null
				? { model }
				: {
						model: { ...model, historyError: null, generation: model.generation + 1 },
						commands: [
							LoadHistory({ sessionId: model.sessionId, generation: model.generation + 1 }),
						],
					},
		ChangedDraft: ({ text }) => ({ model: { ...model, draft: text } }),
		// Before the history is read the draft stays: a send then would drop the history.
		SubmittedComposer: () =>
			model.historyReady ? send({ ...model, draft: "" }, model.draft) : { model },
		ClickedSuggestion: ({ text }) => send(model, text),
		ClickedRetrySend: ({ text }) => send(model, text),
		ClickedContinue: () => send(model, "Continue."),
		ClickedStop: () =>
			isLoading(model)
				? {
						model: {
							...model,
							stream: null,
							generation: model.generation + 1,
							status: "ready",
							messages: Arr.map(model.messages, finalizeStreamingText),
						},
						commands: [AbortTurn({ sessionId: model.sessionId })],
					}
				: { model },
		// A send outlives a Stop (the tail starts after the POST): its bubble still shown, it adopts the
		// cursor under a fresh generation so the server's `turn-end` settles the turn.
		CompletedPostMessage: ({ generation, localId, text, result }) => {
			if (!Arr.some(model.messages, (entry) => entry.id === localId)) return { model }
			const tail = generation === model.generation ? generation : model.generation + 1
			// Stopped and followed by a newer send: this answer only settles its own bubble.
			const isSuperseded = generation !== model.sendGeneration
			return Result.match(result, {
				onSuccess: (sent) => {
					const messages = Arr.map(model.messages, (entry) =>
						entry.id === localId ? { ...entry, id: sent.messageId } : entry,
					)
					return isSuperseded
						? { model: { ...model, messages } }
						: {
								model: {
									...model,
									messages,
									generation: tail,
									stream: { generation: tail, cursor: sent.cursor },
									lastSeq: sent.cursor,
								},
							}
				},
				onFailure: (error) => ({
					model: {
						...model,
						status: isSuperseded ? model.status : "ready",
						messages: Arr.filter(model.messages, (entry) => entry.id !== localId),
						// A stopped send must not offer a retry that the newer send would block.
						failedSend: isSuperseded ? model.failedSend : { message: text, error },
					},
				}),
			})
		},
		ReceivedChatEvents: ({ generation, events, nowMs }) =>
			model.stream === null || model.stream.generation !== generation
				? { model }
				: { model: Arr.reduce(events, model, (acc, event) => foldEvent(acc, event, nowMs)) },
		FailedChatStream: ({ generation, message: error }) =>
			model.stream === null || model.stream.generation !== generation
				? { model }
				: { model: { ...model, status: "error", error, stream: null } },
		CompletedAbortTurn: () => ({ model }),
		ToggledPanel: ({ id }) => ({ model: { ...model, openPanels: toggle(model.openPanels, id) } }),
		GotCopyMessage: ({ id, message: child }) => {
			const result = CopyButton.update(model.copies[id] ?? CopyButton.init(), child)
			return {
				model: { ...model, copies: { ...model.copies, [id]: result.model } },
				commands: Command.mapMessages(result.commands ?? [], (inner) =>
					Message.GotCopyMessage({ id, message: inner }),
				),
			}
		},
		CompletedParseMarkdown: ({ parsed }) => ({
			model: {
				...model,
				markdown: {
					...model.markdown,
					...Rec.fromEntries(
						Arr.map(parsed, ({ text, document }) => [text, { document, isStale: false }]),
					),
				},
				markdownPending: Arr.filter(
					model.markdownPending,
					(text) => !Arr.some(parsed, (entry) => entry.text === text),
				),
			},
		}),
		ClickedCopyCode: ({ code }) => ({ model, commands: [CopyCode({ code })] }),
		ClickedDownloadCode: ({ code, language }) => ({
			model,
			commands: [DownloadCode({ code, language })],
		}),
		CompletedCodeAction: () => ({ model }),
		CompletedMountJump: () => ({ model }),
		CompletedMountClock: () => ({ model }),
		GotTaskSheetMessage: ({ toolCallId, message: child }) => {
			const sheet = Dialog.update(
				model.taskSheets[toolCallId] ?? Dialog.init(taskSheetId(toolCallId), "sheet"),
				child,
			)
			return {
				model: { ...model, taskSheets: { ...model.taskSheets, [toolCallId]: sheet.model } },
				commands: Command.mapMessages(sheet.commands ?? [], (inner) =>
					Message.GotTaskSheetMessage({ toolCallId, message: inner }),
				),
			}
		},
		GotChartMessage: ({ id, message: child }) => {
			const chart = Chart.update(model.charts[id] ?? Chart.init(), child)
			return {
				model: { ...model, charts: { ...model.charts, [id]: chart.model } },
				commands: Command.mapMessages(chart.commands ?? [], (inner) =>
					Message.GotChartMessage({ id, message: inner }),
				),
			}
		},
		...chartEnvHandlers(model),
		GotMinimapMessage: ({ message: child }) => ({
			model: { ...model, minimap: updateMinimap(model.minimap, child) },
		}),
		ClickedApprove: ({ toolCallId, tool }) => decide(model, toolCallId, tool, "approve"),
		ClickedDeny: ({ toolCallId }) => decide(model, toolCallId, "", "deny"),
		CompletedDecideApproval: ({ toolCallId, tool, decision, result }) => {
			const settled = { ...model, decidingApprovals: without(model.decidingApprovals, toolCallId) }
			const resolve = (outcome: "applied" | "denied") => ({
				...settled,
				resolvedApprovals: { ...settled.resolvedApprovals, [toolCallId]: outcome },
			})
			return Result.match(result, {
				onSuccess: (outcome): Return =>
					decision === "deny"
						? { model: resolve("denied") }
						: outcome.isError
							? {
									model: settled,
									outMessage: toast("error", outcome.content || `Couldn't apply ${tool}`),
								}
							: { model: resolve("applied"), outMessage: toast("success", "Change applied") },
				onFailure: (): Return => ({
					model: settled,
					outMessage: toast(
						"error",
						decision === "deny" ? "Couldn't deny this change" : `Couldn't apply ${tool}`,
					),
				}),
			})
		},
	})

const decide = (model: Model, toolCallId: string, tool: string, decision: "approve" | "deny"): Return =>
	model.decidingApprovals.includes(toolCallId)
		? { model }
		: {
				model: { ...model, decidingApprovals: [...model.decidingApprovals, toolCallId] },
				commands: [DecideApproval({ sessionId: model.sessionId, toolCallId, tool, decision })],
			}

export const update = (model: Model, message: Message): Return =>
	followCharts(followMarkdown(step(model, message)))
