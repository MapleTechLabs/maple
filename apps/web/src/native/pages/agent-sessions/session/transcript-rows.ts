/** The transcript's rows and the markdown bodies they show, shared by the view and the parse queries. */
import {
	assembleTranscript,
	type PreparedTranscript,
	prepareTranscript,
	spanModel,
	type TranscriptRow,
} from "@maple/agent-sessions"
import { Array as Arr } from "effect"
import { disclosed, shownMarkdown } from "./Bodies"
import type { SessionData } from "./data"
import type { SessionModel } from "./messages"

type Prepared = Readonly<{
	toolResults: SessionData["toolResults"]
	query: string
	showThinking: boolean
	prepared: PreparedTranscript
}>
type Assembled = Readonly<{
	collapsedTurns: ReadonlyArray<string>
	hasMore: boolean
	rows: ReadonlyArray<TranscriptRow>
}>

// The session is prepared once per filter, not on every render (each virtualizer window change draws).
const preparedBySession = new WeakMap<SessionData["turns"], Prepared>()
const assembledByPrepared = new WeakMap<PreparedTranscript, Assembled>()

const preparedOf = (model: SessionModel, data: SessionData): PreparedTranscript => {
	const query = model.query
	const showThinking = model.options.showThinking
	const hit = preparedBySession.get(data.turns)
	if (
		hit !== undefined &&
		hit.toolResults === data.toolResults &&
		hit.query === query &&
		hit.showThinking === showThinking
	)
		return hit.prepared
	const prepared = prepareTranscript({
		turns: data.turns,
		toolResults: data.toolResults,
		query,
		showThinking,
	})
	preparedBySession.set(data.turns, { toolResults: data.toolResults, query, showThinking, prepared })
	return prepared
}

/** The rows, in reading order, for the toolbar's filter and the reader's collapses. */
export const transcriptRows = (model: SessionModel, data: SessionData): ReadonlyArray<TranscriptRow> => {
	const prepared = preparedOf(model, data)
	const collapsedTurns = model.collapsedTurns
	const hasMore = data.progress !== undefined && !data.progress.agentSpansComplete
	const hit = assembledByPrepared.get(prepared)
	if (hit !== undefined && hit.collapsedTurns === collapsedTurns && hit.hasMore === hasMore) return hit.rows
	const rows = assembleTranscript(prepared, { collapsedTurns: new Set(collapsedTurns), hasMore })
	assembledByPrepared.set(prepared, { collapsedTurns, hasMore, rows })
	return rows
}

/** Assistant rows that continue the previous speaker: same depth, same model, no failure between. */
export const continuedKeys = (rows: ReadonlyArray<TranscriptRow>): ReadonlySet<string> => {
	const keys = new Set<string>()
	Arr.reduce<TranscriptRow, Readonly<{ depth: number; model: string | undefined }> | undefined>(
		rows,
		undefined,
		(speaker, row) => {
			if (row.kind === "assistant") {
				const model = spanModel(row.span)
				if (speaker !== undefined && speaker.depth === row.depth && speaker.model === model)
					keys.add(row.key)
				return row.failed || model === undefined ? undefined : { depth: row.depth, model }
			}
			return row.kind === "tool" || row.kind === "thinking" || row.kind === "structure"
				? speaker
				: undefined
		},
	)
	return keys
}

/** Every markdown text the transcript's rows lay out. */
export const transcriptMarkdown = (
	openRows: ReadonlyArray<string>,
	rows: ReadonlyArray<TranscriptRow>,
): ReadonlyArray<string> =>
	Arr.flatMap(rows, (row) => {
		switch (row.kind) {
			case "user":
				return shownMarkdown(openRows, row.key, row.text)
			case "prompt":
				return shownMarkdown(openRows, row.key, row.text)
			case "assistant":
				return row.text === undefined ? [] : shownMarkdown(openRows, row.key, row.text)
			case "system":
				return disclosed(openRows, row.key, false) ? shownMarkdown(openRows, row.key, row.text) : []
			default:
				return []
		}
	})
