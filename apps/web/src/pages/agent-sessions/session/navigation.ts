/**
 * The waterfall's keyboard span cursor and the `?span=` landing of the waterfall and the transcript:
 * both lists are virtualized, so a scroll is a request their Mount carries out.
 */
import { Number as Num, Array as Arr, Option } from "effect"
import { emptyWindow } from "../model/kit/virtualize"
import type { ListsState, ScrollRequest } from "./messages"
import type { WaterfallRow } from "./waterfall-rows"
import type { TranscriptRow } from "@maple/agent-sessions"

export type SpanKey = "Next" | "Previous" | "Open" | "Escape"

/** The lists of `view`: what the model keeps for it, or a fresh start when it kept another view's. */
export const listsOf = (lists: ListsState, view: string): ListsState =>
	lists.view === view
		? lists
		: {
				view,
				waterfallWindow: emptyWindow,
				transcriptWindow: emptyWindow,
				focusedSpanId: null,
				scroll: null,
				landed: false,
			}

const scrollTo = (
	lists: ListsState,
	index: number,
	align: ScrollRequest["align"],
	reveal: boolean,
): ScrollRequest => ({ seq: Num.increment(lists.scroll?.seq ?? 0), index, align, reveal })

/** The span rows of the open waterfall, in order, with their row index. */
export const spanRows = (rows: ReadonlyArray<WaterfallRow>) =>
	Arr.flatMap(rows, (row, index) => (row.kind === "span" ? [{ spanId: row.span.spanId, index }] : []))

export type Landing = Readonly<{
	spanId: string
	index: number
	align: ScrollRequest["align"]
	reveal: boolean
}>

/** Where an unspent `?span=` lands: the waterfall centres its row (and puts the cursor there). */
export const waterfallLanding = (
	lists: ListsState,
	rows: ReadonlyArray<WaterfallRow>,
	landingId: string | undefined,
): Landing | undefined => {
	if (lists.landed || landingId === undefined) return undefined
	return Option.getOrUndefined(
		Option.map(
			Arr.findFirst(spanRows(rows), (row) => row.spanId === landingId),
			(row) => ({ spanId: landingId, index: row.index, align: "center" as const, reveal: true }),
		),
	)
}

/** Where an unspent `?span=` lands in the transcript: its block, centred. */
export const transcriptLanding = (
	lists: ListsState,
	rows: ReadonlyArray<TranscriptRow>,
	landingId: string | undefined,
): Landing | undefined => {
	if (lists.landed || landingId === undefined) return undefined
	return Option.getOrUndefined(
		Option.map(
			Arr.findFirstIndex(rows, (row) => "span" in row && row.span.spanId === landingId),
			(index) => ({ spanId: landingId, index, align: "center" as const, reveal: false }),
		),
	)
}

/** The lists with a landing spent: the view draws this before the page hears it was drawn. */
export const landed = (lists: ListsState, landing: Landing | undefined, focuses: boolean): ListsState =>
	landing === undefined
		? lists
		: {
				...lists,
				landed: true,
				focusedSpanId: focuses ? landing.spanId : lists.focusedSpanId,
				scroll: scrollTo(lists, landing.index, landing.align, landing.reveal),
			}

/** j/k and the arrows walk the visible span rows. */
export const moveCursor = (
	lists: ListsState,
	rows: ReadonlyArray<WaterfallRow>,
	delta: 1 | -1,
): ListsState => {
	const spans = spanRows(rows)
	if (spans.length === 0) return lists
	const current =
		lists.focusedSpanId === null
			? -1
			: Option.getOrElse(
					Arr.findFirstIndex(spans, (row) => row.spanId === lists.focusedSpanId),
					() => -1,
				)
	const next =
		delta === 1
			? current < 0
				? 0
				: Num.ReducerMin.combine(Num.increment(current), Num.decrement(spans.length))
			: current <= 0
				? 0
				: Num.decrement(current)
	const target = spans[next]
	if (target === undefined) return lists
	return { ...lists, focusedSpanId: target.spanId, scroll: scrollTo(lists, target.index, "auto", false) }
}
