// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The chat's update as a pure step: the next Model, the Commands to run (answering with
 * `ChatMessage`s, or silent), and a toast for the host. The page folds it like a chart's update.
 */
import type { Command, Component } from "@effect/ui"
import { chartFences } from "@maple/domain/chat-chart-spec"
import * as Chart from "@maple/views/charts/chart"
import { isHighlighterReady } from "@maple/views/lib/highlight"
import { Array as Arr, Record as Rec, String as Str } from "effect"
import {
	type AbortChatTurn,
	type DecideChatApproval,
	type LoadChatHistory,
	ParseChatMarkdown,
	type PostChatMessage,
} from "./chat-commands"
import { type ChatMessage, type ChatModel, type ReadOnly } from "./chat-model"
import { highlight, highlightedFences, highlightKey } from "./code-highlight"
import { transcriptMarkdown } from "./rich-text"
import { initMinimap } from "./turn-minimap"

type ChatServices = LoadChatHistory | PostChatMessage | AbortChatTurn | DecideChatApproval

/** A step's Commands that answer with a chat message. */
export type ChatCommand = Command.Command<ChatMessage, ChatServices>
/** Commands with nothing to report (copy, download, abort). */
export type SilentCommand = Command.Command<Component.Noop, ChatServices>

export type ChatToast = Readonly<{ type: "success" | "error"; title: string }>

export type ChatStep = Readonly<{
	model: ChatModel
	commands: ReadonlyArray<ChatCommand>
	silent: ReadonlyArray<SilentCommand>
	toast: ChatToast | null
}>

export const stepOf = (model: ChatModel, fields: Partial<Omit<ChatStep, "model">> = {}): ChatStep => ({
	model,
	commands: fields.commands ?? [],
	silent: fields.silent ?? [],
	toast: fields.toast ?? null,
})

type MarkdownEntry = ChatModel["markdown"][string]

/** The longest parsed text an on-screen body extends: a streaming body's previous version. */
const parsedPrefix = (cache: ChatModel["markdown"], text: string): MarkdownEntry | undefined =>
	Arr.reduce<[string, MarkdownEntry], [string, MarkdownEntry] | undefined>(
		Arr.filter(
			Rec.toEntries(cache),
			([key, entry]) => !entry.isStale && key !== text && Str.startsWith(key)(text),
		),
		undefined,
		(best, pair) => (best === undefined || pair[0].length > best[0].length ? pair : best),
	)?.[1]

/** Each fence not coloured yet, coloured. */
const withHighlights = (
	model: ChatModel,
	fences: ReadonlyArray<{ readonly language: string; readonly code: string }>,
): ChatModel => {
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

/**
 * The cache keeps only the bodies on screen (a body still parsing shows its previous version's
 * parse), parses each missing one unless an earlier version is in flight, and colours its fences.
 */
const followMarkdown = (step: ChatStep): ChatStep => {
	const model = step.model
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
	return {
		...step,
		model: coloured,
		commands:
			missing.length === 0
				? step.commands
				: [...step.commands, ParseChatMarkdown.make({ texts: missing })],
	}
}

/** A ```chart fence anywhere in the thread has the page read the plotting runtime, once. */
const followCharts = (step: ChatStep): ChatStep =>
	step.model.hasCharts ||
	!Arr.some(transcriptMarkdown(step.model.messages), (text) => chartFences(text).length > 0)
		? step
		: { ...step, model: { ...step.model, hasCharts: true } }

/** The chat on entry, before its history is read. */
export const chatInitModel = (sessionId: string, readOnly: ReadOnly = null): ChatModel => ({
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
	resolvedApprovals: {},
	decidingApprovals: [],
	charts: {},
	hasCharts: false,
	minimap: initMinimap(),
	highlights: {},
	openTask: null,
	markdown: {},
	markdownPending: [],
})

export const toggle = (ids: ReadonlyArray<string>, id: string): ReadonlyArray<string> =>
	ids.includes(id) ? Arr.filter(ids, (other) => other !== id) : [...ids, id]

export const without = (ids: ReadonlyArray<string>, id: string): ReadonlyArray<string> =>
	Arr.filter(ids, (other) => other !== id)

/** A chart's own step, kept by the fence's source. */
export const stepChart = (model: ChatModel, id: string, message: Chart.Message): ChatModel => ({
	...model,
	charts: { ...model.charts, [id]: Chart.update(model.charts[id] ?? Chart.init(), message).model },
})

/** After every step: the markdown cache and the chart flag follow the thread. */
export const followThread = (step: ChatStep): ChatStep => followCharts(followMarkdown(step))
