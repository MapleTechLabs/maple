/** The transcript with every row mounted, for its block parity (the page states mount none on the server). */
import type { TranscriptRow } from "@maple/agent-sessions"
import { Array as Arr } from "effect"

export type RowsState = Readonly<{
	showPayloads: boolean
	/** Open every system prompt and reasoning block. */
	isOpen: boolean
}>

export const ROWS_STATES: ReadonlyArray<readonly [string, RowsState]> = [
	["transcript-rows", { showPayloads: false, isOpen: false }],
	["transcript-rows-open", { showPayloads: true, isOpen: true }],
]

/** The first two rows of each kind mounted, at no measured offset: every block, a bounded baseline. */
export const allRowsWindow = (rows: ReadonlyArray<TranscriptRow>) => ({
	items: Arr.flatMap(rows, (row, index) =>
		Arr.filter(rows.slice(0, index), (earlier) => earlier.kind === row.kind).length < 2
			? [{ index, start: 0, end: 0 }]
			: [],
	),
	totalSize: 0,
	scrollMargin: 0,
})

/** The disclosures the open state flips: system prompts and reasoning. */
export const openKeysOf = (rows: ReadonlyArray<TranscriptRow>, state: RowsState): ReadonlyArray<string> =>
	state.isOpen
		? Arr.flatMap(rows, (row) => (row.kind === "system" || row.kind === "thinking" ? [row.key] : []))
		: []
