// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Transcript view: the session read as a conversation, one virtualized, measured row per block. */
import { Mount } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import type { TranscriptRow } from "@maple/agent-sessions"
import { cn } from "@maple/ui/lib/utils"
import { EmptyMessage } from "@maple/views/kit/Empty"
import { Array as Arr, String as Str } from "effect"
import { virtualize, type VirtualWindow } from "../../../../page/agent-sessions/kit/virtualize"
import type { BodyHost } from "./Bodies"
import type { SessionData } from "./data"
import { type ListsState, SessionMessage as Msg, type SessionModel } from "./messages"
import { AssistantBlock, PromptBlock, StructureRow, ToolBlock } from "./TranscriptCalls"
import {
	DividerBlock,
	LaneClose,
	LaneOpen,
	NoteBlock,
	ParallelMarker,
	ParallelTurnsMarker,
} from "./TranscriptLanes"
import { EmptyTurnRow, SystemBlock, ThinkingBlock, TurnChapter, UserBlock } from "./TranscriptMessages"
import { continuedKeys, transcriptRows } from "./transcript-rows"
import { COLUMN } from "./TranscriptShell"

type H = Html.H<Msg>

/** Starting guesses only: every mounted row is measured. */
const ROW_ESTIMATE = {
	turn: 38,
	"empty-turn": 30,
	user: 92,
	system: 42,
	assistant: 100,
	prompt: 130,
	thinking: 42,
	tool: 180,
	"lane-open": 44,
	"lane-close": 34,
	parallel: 34,
	"parallel-turns": 34,
	structure: 30,
	note: 86,
	divider: 60,
} satisfies Record<TranscriptRow["kind"], number>

/** The virtualizer with direct DOM updates: rows measured, placed and the list sized off-render. */
const VirtualizeTranscript = Mount.makeStream(
	"VirtualizeAgentSessionTranscript",
	{},
	(element: HTMLElement) =>
		virtualize(
			element,
			{
				overscan: 12,
				isMeasured: true,
				container: ":scope > div",
				rows: ":scope > div > [data-index]",
				isAnimationFrameResize: true,
			},
			(window) => window,
		),
)

export type TranscriptOptions = Readonly<{
	model: SessionModel
	lists: ListsState
	data: SessionData
	host: BodyHost
	openSpanId: string | undefined
	timeZone: string
	nowMs: number
}>

const isSelectedRow = (openSpanId: string | undefined, row: TranscriptRow): boolean =>
	"span" in row && row.span.spanId === openSpanId

const Block = (h: H, options: TranscriptOptions, continued: ReadonlySet<string>, row: TranscriptRow) => {
	const { model, host, timeZone, nowMs } = options
	const callState = {
		isContinued: continued.has(row.key),
		isSelected: isSelectedRow(options.openSpanId, row),
		timeZone,
		nowMs,
	}
	switch (row.kind) {
		case "turn":
			return TurnChapter(h, row, timeZone, model.collapsedTurns.includes(row.turn.id))
		case "empty-turn":
			return EmptyTurnRow(h, row)
		case "user":
			return UserBlock(h, host, row, timeZone, nowMs)
		case "system":
			return SystemBlock(h, host, row)
		case "assistant":
			return AssistantBlock(h, host, row, callState)
		case "prompt":
			return PromptBlock(h, host, row, timeZone, nowMs)
		case "thinking":
			return ThinkingBlock(h, host, row, timeZone)
		case "tool":
			return ToolBlock(h, host, row, timeZone, model.options.showPayloads)
		case "lane-open":
			return LaneOpen(h, host, row, { timeZone, nowMs, showPayloads: model.options.showPayloads })
		case "lane-close":
			return LaneClose(h, host, row, model.options.showPayloads)
		case "parallel":
			return ParallelMarker(h, row, timeZone)
		case "parallel-turns":
			return ParallelTurnsMarker(h, row, timeZone)
		case "structure":
			return StructureRow(h, row, callState)
		case "note":
			return NoteBlock(h, row)
		case "divider":
			return DividerBlock(h, row, options.data.progress, timeZone, nowMs)
	}
}

export const Transcript = (h: H, options: TranscriptOptions) => {
	const { model, lists } = options
	const rows = transcriptRows(model, options.data)
	if (rows.length === 0)
		return EmptyMessage(h).children(
			Str.trim(model.query) === ""
				? "No AI activity in this session. Its spans are HTTP and database work, which the transcript excludes. The Traces view shows them."
				: "No blocks match these filters",
		)
	const continued = continuedKeys(rows)
	const mounted = Arr.flatMap(lists.transcriptWindow.items, (item) => {
		const row = rows[item.index]
		return row === undefined ? [] : [{ row, index: item.index }]
	})
	const scroll = lists.scroll
	return h.div.class(cn(COLUMN, "pt-2")).children(
		h.div
			.attrs({
				"data-virtual-keys": Arr.join(
					Arr.map(rows, (row) => row.key),
					"\n",
				),
				"data-virtual-estimates": Arr.join(
					Arr.map(rows, (row) => String(ROW_ESTIMATE[row.kind])),
					",",
				),
				"data-virtual-scroll":
					scroll === null
						? undefined
						: `${scroll.seq}:${scroll.index}:${scroll.align}:${scroll.reveal ? 1 : 0}`,
			})
			.onMount(
				VirtualizeTranscript().pipe(
					Mount.map((window: VirtualWindow) => Msg.ChangedTranscriptWindow({ window })),
				),
			)
			.children(
				h.div.class("relative w-full").children(
					Arr.map(mounted, ({ row, index }) =>
						h.div
							.key(row.key)
							.attrs({
								"data-index": String(index),
								"data-slot": "transcript-row",
								class: "absolute inset-x-0 top-0",
							})
							.children(Block(h, options, continued, row)),
					),
				),
			),
	)
}
