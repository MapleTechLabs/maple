// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { Number as Num, Array as Arr, Option, String as Str } from "effect"
import { PRESSABLE_BASE } from "./pressable.helpers"
import {
	BAR_CLASS,
	BAR_TONE,
	barRoomPct,
	FOCUS_CLASS,
	LABEL_COLUMN,
	MIN_BAR_PX,
	placeBar,
	type TimelineBar,
	type TimelineBarTone,
	timelineDays,
	type TimelineRow,
} from "./shift-timeline.helpers"
import { HStack, VStack } from "./Stack"
import { styleText } from "./style-text"
import { tooltipTrigger } from "./TooltipTrigger"
import { Typography } from "./Typography"

// `ShiftTimeline` (Effect UI): rows of time bars over a day-ruled axis in one time zone, with a
// now line (an on-call schedule's layers and its final row), as `../ui/shift-timeline` draws it.

export {
	barRoomPct,
	placeBar,
	type TimelineBar,
	type TimelineBarTone,
	type TimelineDay,
	timelineDays,
	type TimelineRow,
	zonedDayStart,
} from "./shift-timeline.helpers"

export type ShiftTimelineOptions<M> = Readonly<{
	fromMs: number
	toMs: number
	timeZone: string
	nowMs: number
	rows: ReadonlyArray<TimelineRow<M>>
	ariaLabel: string
	/** Read out in place of the now line, which is drawn only ("Now, Tue 10 Nov, 11:30"). */
	nowLabel?: string | undefined
	/** Names the axis's zone in the label column's header ("Europe/Berlin"). */
	zoneLabel?: string | undefined
	/** A key under the timeline for the bar tones it uses. */
	legend?: ReadonlyArray<Readonly<{ tone: TimelineBarTone; label: string }>> | undefined
}>

const BarView = <M>(
	h: Html.H<M>,
	fromMs: number,
	toMs: number,
	bar: TimelineBar<M>,
	limitPct: number,
	isTabStop: boolean,
) =>
	Option.match(placeBar(fromMs, toMs, bar.startMs, bar.endMs), {
		onNone: () => [],
		onSome: ({ leftPct, widthPct }) => {
			// A 2px gutter keeps back-to-back shifts apart; a floor keeps an hour-long one hittable, but
			// never reaches past the next bar's start.
			const shared = {
				style: styleText({
					left: `${leftPct}%`,
					width: `calc(${widthPct}% - 2px)`,
					"min-width": `min(${MIN_BAR_PX}px, calc(${Num.subtract(limitPct, leftPct)}% - 2px))`,
				}),
				id: bar.id,
				...tooltipTrigger(bar.title),
			}
			// The label shows from 3.75rem of bar (3rem of text), the short one from two characters' room.
			const text = [
				Typography(h, {
					size: "xs",
					truncate: true,
					className: "hidden px-1.5 leading-6 @min-[3.75rem]:block",
				}).children(bar.label),
				bar.shortLabel !== undefined &&
					Typography(h, {
						size: "xs",
						className: "hidden text-center leading-6 @min-[1.25rem]:block @min-[3.75rem]:hidden",
					})
						.attr("aria-hidden", "true")
						.children(bar.shortLabel),
			]
			return [
				bar.onClick === undefined
					? h.div
							.key(bar.key)
							.attrs({
								...shared,
								class: cn(BAR_CLASS, BAR_TONE[bar.tone], FOCUS_CLASS),
								// Read-only bars still reach the keyboard and a screen reader, named by their tooltip.
								role: "img",
								tabindex: isTabStop ? "0" : "-1",
								"aria-label": bar.title,
							})
							.children(text)
					: h.button
							.key(bar.key)
							.attrs({
								type: "button",
								class: cn(
									PRESSABLE_BASE,
									cn(
										BAR_CLASS,
										BAR_TONE[bar.tone],
										"hover:border-border-strong active:border-border-strong",
									),
								),
								"data-slot": "pressable",
								"aria-label": bar.title,
								...shared,
							})
							.on("click", bar.onClick)
							.children(text),
			]
		},
	})

/**
 * The timeline: a header of days, then one row per lane (label column, bars track), ruled by day,
 * with a now line when `nowMs` is inside the range. Scrolls sideways under a phone's width.
 */
export const ShiftTimeline = <M>(h: Html.H<M>, options: ShiftTimelineOptions<M>) => {
	const { fromMs, toMs } = options
	const days = timelineDays(fromMs, toMs, options.timeZone)
	const now = placeBar(fromMs, toMs, options.nowMs, Num.increment(options.nowMs))
	const rules = h.div
		.attrs({ "aria-hidden": "true", class: "pointer-events-none absolute inset-0" })
		.children(
			Arr.map(days, (day) =>
				h.div.key(`rule-${day.startMs}`).attrs({
					"data-weekend": day.isWeekend ? "true" : undefined,
					class: cn(
						"absolute inset-y-0 border-l border-border-subtle",
						day.isWeekend && "bg-surface-sunken",
					),
					style: styleText({ left: `${day.leftPct}%`, width: `${day.widthPct}%` }),
				}),
			),
		)
	const nowLine = Option.match(now, {
		onNone: () => [],
		onSome: ({ leftPct }) => [
			h.div.key("now").attrs({
				"data-slot": "timeline-now",
				"aria-hidden": "true",
				class: "pointer-events-none absolute inset-y-0 w-px bg-primary",
				style: styleText({ left: `${leftPct}%` }),
			}),
		],
	})
	const header = h.div.attrs({ class: "flex border-b", role: "row" }).children(
		h.div.attrs({ class: cn(LABEL_COLUMN, "flex items-center"), role: "columnheader" }).children(
			h.span.class("sr-only").children("Lane"),
			options.zoneLabel !== undefined &&
				Typography(h, {
					size: "2xs",
					tone: "muted",
					truncate: true,
					className: "block",
				}).children(options.zoneLabel),
		),
		// One header for the track, as each row has one cell for it; the days label it visually.
		h.div.attrs({ class: "relative h-8 grow", role: "columnheader", "aria-label": "Shifts" }).children(
			Arr.map(days, (day, index) =>
				h.div
					.key(`day-${day.startMs}`)
					.attrs({
						class: "@container absolute inset-y-0 overflow-hidden border-l border-border-subtle",
						style: styleText({ left: `${day.leftPct}%`, width: `${day.widthPct}%` }),
					})
					.children(
						// Read out in full; the two drawn forms below shorten or hide it by the day's width.
						h.span.class("sr-only").children(day.label),
						// "Tue 10" where a day is wide enough, else the weekday's letter over the date.
						Typography(h, {
							size: "xs",
							tone: "muted",
							numeric: true,
							truncate: true,
							className: "hidden px-1.5 py-1.5 @min-[3.5rem]:block",
						})
							.attr("aria-hidden", "true")
							.children(`${day.weekday} ${day.dayOfMonth}`),
						VStack(h, {
							gap: "0",
							align: "center",
							justify: "center",
							className: "h-full @min-[3.5rem]:hidden",
						})
							.attr("aria-hidden", "true")
							.children(
								Typography(h, {
									size: "2xs",
									tone: "faint",
									className: "leading-3",
								}).children(Str.slice(0, 1)(day.weekday)),
								Typography(h, {
									size: "2xs",
									tone: "muted",
									numeric: true,
									// Days too narrow for two digits date only the first day and each Monday.
									className:
										index === 0 || day.weekday === "Mon"
											? "leading-3"
											: "invisible leading-3 @min-[1.25rem]:visible",
								}).children(String(day.dayOfMonth)),
							),
					),
			),
		),
	)
	const rowView = (row: TimelineRow<M>) =>
		h.div
			.key(row.key)
			.attrs({ class: "flex border-b last:border-b-0", role: "row" })
			.children(
				VStack(h, { gap: "0", justify: "center", className: cn(LABEL_COLUMN, "py-1.5") })
					.attr("role", "rowheader")
					.children(
						Typography(h, { size: "xs", weight: "medium", truncate: true }).children(row.label),
						row.detail !== undefined &&
							Typography(h, { size: "2xs", tone: "muted", truncate: true }).children(
								row.detail,
							),
					),
				h.div.attrs({ class: "relative h-8 grow", role: "cell" }).children(
					// Bars wholly outside the range draw nothing, so they count as none.
					row.emptyText !== undefined &&
						!Arr.some(row.bars, (bar) =>
							Option.isSome(placeBar(fromMs, toMs, bar.startMs, bar.endMs)),
						)
						? [
								Typography(h, {
									size: "xs",
									tone: "faint",
									className: "block px-2 leading-8",
								}).children(row.emptyText),
							]
						: Arr.flatMap(row.bars, (bar) =>
								BarView(
									h,
									fromMs,
									toMs,
									bar,
									barRoomPct(fromMs, toMs, row.bars, bar),
									row.isTabStop ?? true,
								),
							),
				),
			)
	const legend = Arr.map(options.legend ?? [], (entry) =>
		HStack(h, { gap: "1.5", as: "span" })
			.key(entry.label)
			.children(
				h.span.attrs({
					"aria-hidden": "true",
					class: cn("size-3 rounded-xs border", BAR_TONE[entry.tone]),
				}),
				Typography(h, { size: "xs", tone: "muted" }).children(entry.label),
			),
	)
	const frame = h.div
		.attrs({ class: "@container overflow-x-auto rounded-md border", "data-slot": "shift-timeline" })
		.children(
			h.div
				.attrs({
					// Fits a frame from 30rem; a narrower one (a phone) scrolls a 45rem track sideways.
					class: "relative min-w-[45rem] @min-[30rem]:min-w-0",
					role: "table",
					"aria-label": options.ariaLabel,
				})
				.children(
					options.nowLabel !== undefined &&
						Option.isSome(now) &&
						h.p.class("sr-only").children(options.nowLabel),
					header,
					h.div
						.class("relative")
						.children(
							h.div
								.class("pointer-events-none absolute inset-y-0 right-0 left-32 @2xl:left-40")
								.children(rules, nowLine),
							Arr.map(options.rows, rowView),
						),
				),
		)
	return legend.length === 0
		? frame
		: VStack(h, { gap: "2" }).children(frame, HStack(h, { gap: "4", wrap: true }).children(legend))
}
