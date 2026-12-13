// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Traces view: the session's turns, spans and idle gaps on one virtualized waterfall. */
import { Mount } from "effect/ui"
import type { Html } from "effect/ui/html"
import {
	classifyAiSpan,
	countTurnTokens,
	isLlmCall,
	type SessionTurn,
	spanFailed,
	spanModel,
	spanTokenBuckets,
} from "@maple/agent-sessions"
import type { AiSessionSpan } from "@maple/domain/http"
import { shortId } from "@maple/ui/lib/ids"
import { EMPTY_VALUE, formatDuration } from "@maple/ui/lib/format"
import { formatSessionDuration } from "@maple/ui/lib/replay-format"
import { cn } from "@maple/ui/lib/utils"
import { Badge, Separator } from "@maple/views/kit/Display"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { Icon } from "@maple/views/kit/Icon"
import { Pressable } from "@maple/views/kit/Pressable"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { styleText } from "@maple/views/kit/style-text"
import { Typography } from "@maple/views/kit/Typography"
import { hstackClass } from "@maple/views/kit/stack.helpers"
import { Number as Num, Array as Arr } from "effect"
import type { DetectedModel } from "../model/kit/detected-models"
import { buildSessionAxis, type SessionAxis } from "../model/kit/session-axis"
import { virtualize, type VirtualWindow } from "../model/kit/virtualize"
import { isDelegation } from "../model/kit/span-filters"
import { AppRoute, hrefOf } from "../../../route"
import { ModelLabel } from "../Marks"
import type { SessionData } from "./data"
import { FailedBadge, SpansFilteredEmpty } from "./Kit"
import { type ListsState, SessionMessage as Msg, type SessionModel } from "./messages"
import { rowHeight, spanTarget, type WaterfallRow, waterfallRowsOf } from "./waterfall-rows"
import {
	AxisGrid,
	COL_AXIS,
	COL_DUR,
	COL_MODEL,
	COL_SPAN,
	COL_TOKENS,
	SpanBar,
	SpanCell,
	tickAnchor,
	TokenCell,
} from "./WaterfallCells"

type H = Html.H<Msg>
type TurnRow = Extract<WaterfallRow, { kind: "turn" }>
type SpanRow = Extract<WaterfallRow, { kind: "span" }>

const TraceLink = (h: H, traceId: string, timestamp: string) =>
	h.a
		.attrs({
			class: cn(
				"shrink-0 cursor-pointer rounded-xs font-mono hover:text-foreground active:text-foreground",
				"focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
			),
			href: hrefOf(AppRoute.Trace({ traceId, search: { t: timestamp } })),
		})
		.children("Trace ", shortId(traceId, "trace"))

const TurnToggle = (h: H, row: TurnRow, isCollapsed: boolean) =>
	Pressable(h, {
		className: cn(
			"flex min-w-0 flex-1 items-center gap-1.5 rounded-xs text-left",
			"focus-visible:ring-ring focus-visible:ring-inset",
		),
	})
		.attr("aria-expanded", isCollapsed ? "false" : "true")
		.on("click", Msg.ToggledTurn({ turnId: row.turn.id }))
		.children(
			Icon(h, isCollapsed ? "ChevronRightIcon" : "ChevronDownIcon", {
				size: 12,
				className: "shrink-0 text-muted-foreground",
			}),
			Eyebrow(h, { tone: "primary", className: "shrink-0" }, [
				`${row.turn.anchorKind === "trace" ? "Segment" : "Turn"} ${row.turn.index}`,
			]),
			Typography(h, { tone: "muted", truncate: true, className: "min-w-0" }).children(
				row.turn.label === undefined
					? h.span.class("italic").children("no captured message")
					: row.turn.label,
			),
			row.turn.failed && FailedBadge(h),
			isCollapsed &&
				Badge(h, { variant: "muted", pill: true, size: "xs", className: "tabular-nums" }).children(
					String(row.visibleCount),
					" spans",
				),
		)

export const TurnHeader = (
	h: H,
	row: TurnRow,
	turns: ReadonlyArray<SessionTurn>,
	axis: SessionAxis,
	isCollapsed: boolean,
	locale: string,
) => {
	const { turn } = row
	const left = Num.multiply(axis.fraction(turn.startMs), 100)
	const width = Num.ReducerMax.combine(
		0.4,
		Num.multiply(Num.subtract(axis.fraction(turn.endMs), axis.fraction(turn.startMs)), 100),
	)
	const traceId = turn.traceIds[0]
	return HStack(h, {
		align: "center",
		className:
			"h-full w-full rounded-md bg-card px-2.5 text-left text-xs hover:bg-surface-sunken active:bg-surface-sunken",
	}).children(
		h.span
			.class(COL_SPAN)
			.children(
				TurnToggle(h, row, isCollapsed),
				traceId !== undefined &&
					Eyebrow(h, { className: hstackClass({ gap: "1", className: "shrink-0" }) }, [
						TraceLink(h, traceId, turn.anchor.timestamp),
						...(turn.traceIds.length > 1
							? [h.span.children("+", String(Num.decrement(turn.traceIds.length)))]
							: []),
					]),
			),
		h.span.class(COL_MODEL).children(turn.agentName ?? EMPTY_VALUE),
		TokenCell(h, countTurnTokens(turn, turns), locale),
		h.span.class(COL_AXIS).children(
			...AxisGrid(h, axis.ticks),
			h.span.attrs({
				class: "absolute inset-y-0 my-auto h-1.5 rounded-xs bg-muted",
				style: styleText({ left: `${left}%`, width: `${width}%` }),
			}),
		),
		h.span.class(cn(COL_DUR, "text-muted-foreground")).children(formatDuration(turn.durationMs)),
	)
}

export type SpanRowState = Readonly<{
	isSelected: boolean
	isRevealed: boolean
	isFocused: boolean
	locale: string
}>

export const SpanRowView = (
	h: H,
	row: SpanRow,
	axis: SessionAxis,
	spansById: ReadonlyMap<string, AiSessionSpan>,
	detect: (model: string) => DetectedModel,
	state: SpanRowState,
) => {
	const { span } = row
	const category = classifyAiSpan(span)
	const isErrored = spanFailed(span)
	const target = spanTarget(span, category)
	const model = category === "tool" ? undefined : spanModel(span)
	// The lane's own tint wins over the error and focus tints; a revealed row's wins over the lane.
	const hasLane = state.isSelected || state.isRevealed
	return Pressable(h, {
		selectedLane: hasLane,
		className: cn(
			"flex h-full w-full items-center px-2.5 text-left text-xs hover:bg-surface-sunken active:bg-surface-sunken",
			"focus-visible:ring-ring focus-visible:ring-inset",
			!hasLane && isErrored && "bg-severity-error-a1",
			!hasLane && state.isFocused && "bg-surface-strong",
			state.isRevealed && "bg-primary-a2",
		),
	})
		.attrs({
			"aria-current": state.isSelected ? "true" : undefined,
			"aria-expanded": state.isSelected ? "true" : "false",
			"aria-haspopup": "dialog",
			"data-revealed": state.isRevealed ? "true" : undefined,
			"data-span-row": span.spanId,
		})
		.on("click", Msg.ClickedWaterfallSpan({ spanId: span.spanId }))
		.children(
			SpanCell(h, span, row.depth, category, isDelegation(span, spansById)),
			h.span
				.attrs({
					class: cn(COL_MODEL, isErrored && "text-severity-error"),
					title: model === undefined && target !== undefined ? target : undefined,
				})
				.children(
					model === undefined
						? (target ?? EMPTY_VALUE)
						: ModelLabel(h, { detected: detect(model), size: 12, title: target }),
				),
			TokenCell(h, isLlmCall(span) ? spanTokenBuckets(span) : undefined, state.locale, isErrored),
			h.span
				.class(COL_AXIS)
				.children(...AxisGrid(h, axis.ticks), SpanBar(h, span, axis, category, isErrored)),
			h.span.class(cn(COL_DUR, "text-muted-foreground")).children(formatDuration(span.durationMs)),
		)
}

export const GapRow = (h: H, durationMs: number) =>
	HStack(h, {
		gap: "3",
		align: "center",
		className: "h-full pr-2.5 pl-20 text-2xs text-muted-foreground",
	}).children(
		h.span.class("shrink-0").children("idle ", formatSessionDuration(durationMs)),
		Separator(h, "horizontal", "flex-1"),
	)

/** The virtualizer over the page scroller: rows are their estimates, never measured. */
export const VirtualizeWaterfall = Mount.makeStream(
	"VirtualizeAgentSessionWaterfall",
	{},
	(element: HTMLElement) =>
		virtualize(
			element,
			{ overscan: 16, isMeasured: false, rows: ":scope > div > [data-index]" },
			(window) => window,
		),
)

const Ruler = (
	h: H,
	axis: SessionAxis,
	gapStarts: ReadonlyArray<Readonly<{ id: string; startMs: number }>>,
) =>
	h.div.class("sticky top-[var(--session-controls-height,0px)] z-10 bg-background").children(
		Eyebrow(h, { variant: "label", as: "div", className: "flex h-7 items-center border-b px-2.5" }, [
			h.span.class(COL_SPAN).children("Span"),
			h.span.class(COL_MODEL).children("Model / target"),
			h.span.class(COL_TOKENS).children("Tokens"),
			h.span.class(cn(COL_AXIS, "flex items-center")).children(
				...Arr.map(axis.ticks, (tick, index) =>
					h.span
						.key(String(tick.fraction))
						.attrs({
							class: cn(
								"absolute whitespace-nowrap normal-case tabular-nums",
								tickAnchor(index, axis.ticks),
							),
							style: styleText({ left: `${Num.multiply(tick.fraction, 100)}%` }),
						})
						.children(tick.label),
				),
				...Arr.map(gapStarts, (gap) =>
					h.span.key(gap.id).attrs({
						"aria-hidden": "true",
						class: "absolute inset-y-0 border-border border-l-2 border-dashed",
						style: styleText({ left: `${Num.multiply(axis.fraction(gap.startMs), 100)}%` }),
					}),
				),
			),
			h.span.class(COL_DUR).children("Dur"),
		]),
		axis.removedGapCount > 0 &&
			h.p
				.class("border-border border-b px-2.5 py-1 text-2xs text-muted-foreground")
				.children(
					"Axis shows active time. ",
					formatSessionDuration(axis.removedMs),
					" of idle removed across",
					" ",
					String(axis.removedGapCount),
					" gap",
					axis.removedGapCount === 1 ? "" : "s",
					".",
				),
	)

export type WaterfallOptions = Readonly<{
	model: SessionModel
	/** The open view's lists, a pending landing already applied. */
	lists: ListsState
	data: SessionData
	openSpanId: string | undefined
	detect: (model: string) => DetectedModel
	locale: string
}>

export const Waterfall = (h: H, options: WaterfallOptions) => {
	const { model, lists, data } = options
	const { turns, summary } = data
	const spans = Arr.flatMap(turns, (turn) => turn.spans)
	const spansById = new Map(Arr.map(spans, (span) => [span.spanId, span]))
	const gaps = model.options.collapseIdle ? summary.idleGaps : []
	const axis = buildSessionAxis({ startMs: summary.startMs, endMs: summary.endMs, collapsedGaps: gaps })
	const rows = waterfallRowsOf(model, data)
	const rowView = (row: WaterfallRow) => {
		if (row.kind === "turn")
			return TurnHeader(h, row, turns, axis, model.collapsedTurns.includes(row.turn.id), options.locale)
		if (row.kind === "gap") return GapRow(h, row.gap.durationMs)
		return SpanRowView(h, row, axis, spansById, options.detect, {
			isSelected: options.openSpanId === row.span.spanId,
			isRevealed: model.revealedSpanId === row.span.spanId,
			isFocused: lists.focusedSpanId === row.span.spanId,
			locale: options.locale,
		})
	}
	const { items, scrollMargin, totalSize } = lists.waterfallWindow
	const scroll = lists.scroll
	return VStack(h, { className: "@container grow" }).children(
		Ruler(h, axis, gaps),
		h.div
			.attrs({
				"data-virtual-keys": Arr.join(
					Arr.map(rows, (row) => row.key),
					"\n",
				),
				"data-virtual-estimates": Arr.join(
					Arr.map(rows, (row) => String(rowHeight(row))),
					",",
				),
				"data-virtual-scroll":
					scroll === null
						? undefined
						: `${scroll.seq}:${scroll.index}:${scroll.align}:${scroll.reveal ? 1 : 0}`,
			})
			.onMount(
				VirtualizeWaterfall().pipe(
					Mount.map((window: VirtualWindow) => Msg.ChangedWaterfallWindow({ window })),
				),
			)
			.children(
				rows.length === 0
					? SpansFilteredEmpty(h)
					: h.div
							.attrs({
								class: "relative w-full",
								style: styleText({ height: `${totalSize}px` }),
							})
							.children(
								...Arr.flatMap(items, (item) => {
									const row = rows[item.index]
									if (row === undefined) return []
									return [
										h.div
											.key(row.key)
											.attrs({
												"data-index": String(item.index),
												class: "absolute inset-x-0 top-0",
												style: styleText({
													height: `${Num.subtract(item.end, item.start)}px`,
													transform: `translateY(${Num.subtract(item.start, scrollMargin)}px)`,
												}),
											})
											.children(rowView(row)),
									]
								}),
							),
			),
	)
}
