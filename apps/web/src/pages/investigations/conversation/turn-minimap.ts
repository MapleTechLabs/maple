// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { HStack } from "@maple/views/kit/Stack"
import { stripChatContext } from "@maple/domain/chat-preamble"
import { cn } from "@maple/ui/lib/utils"
import { Number as Num, Option, Schema, Array as Arr, String as Str } from "effect"
import { Mount } from "effect/ui"
import { isMachineTurn, messageText, type TranscriptRow } from "./transcript-rows"
import type { Html } from "effect/ui/html"
import { styleText } from "@maple/views/kit/style-text"
import { type MinimapEvent, MountTurnMinimap } from "./turn-minimap-mount"
import { SubtleSeparator } from "@maple/views/kit/Display"
import { Icon } from "@maple/views/kit/Icon"
import { IconButton } from "@maple/views/kit/IconButton"
import { Pressable } from "@maple/views/kit/Pressable"
import { Typography } from "@maple/views/kit/Typography"

// The turn minimap: one marker per human turn down the transcript's gutter, lit while its turn
// is on screen; hovering previews a turn, a click jumps. The pointer, keyboard and scrolling
// live in `MountTurnMinimap` (`turn-minimap-mount.ts`).

const ITEM_SPACING_PX = 8
const MAX_HEIGHT_CSS = "calc(100% - 6rem)"
const CONTENT_MAX_WIDTH_PX = 768
const PERSISTENT_GUTTER_PX = 48
const HIT_STRIP_INSET_PX = 12
const HIT_STRIP_MAX_WIDTH_PX = 40
const EXPANDED_HIT_STRIP_WIDTH = "22rem"
export const TURN_MINIMAP_MIN_ITEMS = 2

export type TurnItem = Readonly<{ id: string; userText: string | null; assistantText: string | null }>

const compactPreview = (text: string): string | null => {
	const compact = Str.trim(Str.replace(/\s+/gu, " ")(text))
	return compact.length > 0 ? compact : null
}

/** One item per human turn, with the first reply's text; every row maps to its turn. */
export const deriveTurnMinimap = (
	rows: ReadonlyArray<TranscriptRow>,
): Readonly<{ items: ReadonlyArray<TurnItem>; turnByRowId: ReadonlyMap<string, number> }> => {
	const items = Arr.reduce<(typeof rows)[number], ReadonlyArray<TurnItem>>(rows, [], (acc, row) => {
		if (row.kind !== "message") return acc
		if (row.message.role === "user" && !isMachineTurn(row.message))
			return [
				...acc,
				{
					id: row.id,
					userText: compactPreview(stripChatContext(messageText(row.message))),
					assistantText: null,
				},
			]
		const current = acc[Num.decrement(acc.length)]
		const text = row.message.role === "assistant" ? compactPreview(messageText(row.message)) : null
		return current !== undefined && text !== null
			? [...acc.slice(0, -1), { ...current, assistantText: text }]
			: acc
	})
	const turnByRowId = new Map(
		Arr.flatMap(rows, (row, index) => {
			const turns = deriveTurnCount(rows.slice(0, Num.increment(index)))
			return turns > 0 ? [[row.id, Num.decrement(turns)] as const] : []
		}),
	)
	return { items, turnByRowId }
}

const deriveTurnCount = (rows: ReadonlyArray<TranscriptRow>): number =>
	Arr.filter(
		rows,
		(row) => row.kind === "message" && row.message.role === "user" && !isMachineTurn(row.message),
	).length

const resolveCurrentTurnIndex = (
	visibleIds: ReadonlyArray<string>,
	turnByRowId: ReadonlyMap<string, number>,
): number | null =>
	Arr.reduce<(typeof visibleIds)[number], number | null>(visibleIds, null, (current, id) => {
		const index = turnByRowId.get(id)
		return index === undefined ? current : current === null || index < current ? index : current
	})

const minimapHeightStyle = (count: number): string =>
	`min(${Num.ReducerMax.combine(1, Num.multiply(Num.decrement(count), ITEM_SPACING_PX))}px, ${MAX_HEIGHT_CSS})`

export const minimapTopPercent = (index: number, count: number): number =>
	count <= 1
		? 0
		: Num.multiply(
				Num.divideUnsafe(
					Num.ReducerMax.combine(0, Num.ReducerMin.combine(index, Num.decrement(count))),
					Num.decrement(count),
				),
				100,
			)

const sideGutterPx = (width: number): number =>
	Num.ReducerMax.combine(
		0,
		Num.divideUnsafe(Num.subtract(width, Num.ReducerMin.combine(width, CONTENT_MAX_WIDTH_PX)), 2),
	)

const hasPersistentGutter = (width: number): boolean =>
	Number.isFinite(width) && width > 0 && sideGutterPx(width) >= PERSISTENT_GUTTER_PX

const hitStripWidth = (width: number): number =>
	!Number.isFinite(width) || width <= 0
		? 0
		: Num.ReducerMax.combine(
				0,
				Num.ReducerMin.combine(
					HIT_STRIP_MAX_WIDTH_PX,
					Num.subtract(Math.floor(sideGutterPx(width)), HIT_STRIP_INSET_PX),
				),
			)

const previewTranslate = (index: number, count: number): string =>
	index <= 0 ? "0%" : index >= Num.decrement(count) ? "-100%" : "-50%"

/** What the rail knows about the page: its width and the rows on screen. */
export const MinimapState = Schema.Struct({
	railWidth: Schema.Number,
	visibleIds: Schema.Array(Schema.String),
	/** The previewed turn (pointer or keyboard), `null` when none. */
	activeIndex: Schema.NullOr(Schema.Number),
})
export type MinimapState = typeof MinimapState.Type

export const initMinimap = (): MinimapState => ({ railWidth: 0, visibleIds: [], activeIndex: null })

/** The rail's state after what its mount reported. */
export const updateMinimap = (state: MinimapState, event: MinimapEvent): MinimapState => {
	switch (event._tag) {
		case "MeasuredMinimapRail":
			return { ...state, railWidth: event.width }
		case "ChangedVisibleRows":
			return { ...state, visibleIds: event.ids }
		case "PreviewedTurn":
			return { ...state, activeIndex: event.index }
	}
}

const step = <M>(h: Html.H<M>, direction: "previous" | "next", target: Option.Option<string>) => {
	const previous = direction === "previous"
	return HStack(h, {
		as: "span",
		inline: true,
		align: "stretch",
		className: cn(
			"pointer-events-auto absolute start-0 z-10 opacity-0 transition-opacity duration-150 focus-within:opacity-100 hover:opacity-100 active:opacity-100",
			previous ? "bottom-[calc(100%+4px)]" : "top-[calc(100%+4px)]",
		),
	}).children(
		IconButton(
			h,
			{
				label: previous ? "Previous turn" : "Next turn",
				hasTooltip: false,
				size: "icon-xs",
				isDisabled: Option.isNone(target),
			},
			[Icon(h, previous ? "ChevronUpIcon" : "ChevronDownIcon", { className: "size-3.5" })],
		).attr("data-turn-target", Option.getOrUndefined(target)),
	)
}

const markerWidth = (distance: number | null): string =>
	distance === 0 ? "w-6 bg-foreground-subtle" : distance === 1 ? "w-4" : distance === 2 ? "w-2.5" : "w-2"

/** The rail, or nothing below two turns; `onEvent` maps what `MountTurnMinimap` reports. */
export const TurnMinimap = <M>(
	h: Html.H<M>,
	rows: ReadonlyArray<TranscriptRow>,
	state: MinimapState,
	onEvent: (event: MinimapEvent) => M,
) => {
	const { items, turnByRowId } = deriveTurnMinimap(rows)
	if (items.length < TURN_MINIMAP_MIN_ITEMS) return null
	const currentIndex = resolveCurrentTurnIndex(state.visibleIds, turnByRowId)
	const visibleTurns = new Set(
		Arr.flatMap(state.visibleIds, (id) => Option.toArray(Option.fromNullishOr(turnByRowId.get(id)))),
	)
	const active = state.activeIndex !== null && state.activeIndex < items.length ? state.activeIndex : null
	const activeItem = active === null ? undefined : items[active]
	const strip = hitStripWidth(state.railWidth)
	const neighbour = (offset: number) =>
		currentIndex === null
			? Option.none()
			: Option.map(Option.fromNullishOr(items[Num.sum(currentIndex, offset)]), (item) => item.id)
	return h.div
		.class(
			cn(
				"pointer-events-none absolute inset-y-0 start-0 z-30 hidden w-full [@media(pointer:fine)]:block",
				hasPersistentGutter(state.railWidth)
					? "opacity-100"
					: "opacity-0 transition-opacity duration-150 focus-within:opacity-100 hover:opacity-100 active:opacity-100",
			),
		)
		.attr("data-slot", "turn-minimap")
		.onMount(MountTurnMinimap().pipe(Mount.map(onEvent)))
		.children(
			h.div
				.class(
					cn(
						"absolute top-1/2 start-3 -translate-y-1/2 select-none",
						strip > 0 ? "pointer-events-auto" : "pointer-events-none",
					),
				)
				.attr(
					"style",
					styleText({
						height: minimapHeightStyle(items.length),
						width: activeItem === undefined ? `${strip}px` : EXPANDED_HIT_STRIP_WIDTH,
					}),
				)
				.children(
					step(h, "previous", neighbour(-1)),
					Pressable(h, {
						label:
							activeItem === undefined
								? "Jump to a turn"
								: `Jump to turn: ${activeItem.userText ?? "user message"}`,
						className: "absolute inset-y-0 start-0 w-full bg-transparent focus-visible:ring-ring",
					})
						.attrs({
							"data-turn-rail": String(items.length),
							"data-turn-current": String(currentIndex ?? 0),
						})
						.children(
							SubtleSeparator(h, "vertical", "absolute top-0 start-3 h-full"),
							Arr.map(items, (item, index) =>
								h.span
									.class(
										cn(
											"pointer-events-none absolute start-0 h-0.5 -translate-y-1/2 rounded-full transition-[width] duration-150",
											visibleTurns.has(index)
												? "bg-foreground/80"
												: "bg-foreground-faint",
											markerWidth(
												active === null
													? null
													: Math.abs(Num.subtract(index, active)),
											),
										),
									)
									.attrs({ "aria-hidden": "true", "data-turn-id": item.id })
									.attr(
										"style",
										styleText({ top: `${minimapTopPercent(index, items.length)}%` }),
									),
							),
							activeItem === undefined || active === null
								? []
								: [
										h.span
											.class(
												"pointer-events-auto absolute start-8 w-80 cursor-text select-text",
											)
											.attr("data-turn-minimap-preview", "")
											.attr(
												"style",
												styleText({
													top: `${minimapTopPercent(active, items.length)}%`,
													transform: `translateY(${previewTranslate(active, items.length)})`,
												}),
											)
											.children(
												h.span
													.class(
														"block rounded-lg border border-border bg-popover p-3 text-start text-popover-foreground shadow-popup",
													)
													.children(
														Typography(h, {
															size: "sm",
															weight: "medium",
															truncate: true,
															className: "block leading-5",
														}).children(activeItem.userText ?? "User message"),
														activeItem.assistantText === null
															? []
															: [
																	h.span
																		.class(
																			"mt-1 line-clamp-3 block text-sm leading-5 text-muted-foreground",
																		)
																		.children(activeItem.assistantText),
																],
													),
											),
									],
						),
					step(h, "next", neighbour(1)),
				),
		)
}
