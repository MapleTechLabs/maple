import { cn } from "@maple/ui/lib/utils"
import { Array as Arr, Option, String as Str } from "effect"
import type { Html, HtmlBuilder } from "foldkit/html"
import { pressable } from "./pressable"
import { hstack, vstack } from "./stack"
import { tooltipTrigger } from "./tooltip-host"
import { typography } from "./typography"
import {
	timelineDays,
	placeBar,
	barRoomPct,
	type TimelineBar,
	type TimelineBarTone,
	type TimelineRow,
	MIN_BAR_PX,
	LABEL_COLUMN,
	FOCUS_CLASS,
	BAR_TONE,
	BAR_CLASS,
} from "./shift-timeline.helpers"
export {
	zonedDayStart,
	timelineDays,
	placeBar,
	type TimelineDay,
	barRoomPct,
	type TimelineBar,
	type TimelineBarTone,
	type TimelineRow,
	MIN_BAR_PX,
	LABEL_COLUMN,
	FOCUS_CLASS,
	BAR_TONE,
	BAR_CLASS,
} from "./shift-timeline.helpers"

const barView = <M>(
	h: HtmlBuilder<M>,
	fromMs: number,
	toMs: number,
	bar: TimelineBar<M>,
	limitPct: number,
	isTabStop: boolean,
): ReadonlyArray<Html> =>
	Option.match(placeBar(fromMs, toMs, bar.startMs, bar.endMs), {
		onNone: () => [],
		onSome: ({ leftPct, widthPct }) => {
			// A 2px gutter keeps back-to-back shifts apart; a floor keeps an hour-long one hittable, but
			// never reaches past the next bar's start.
			const style = h.Style({
				left: `${leftPct}%`,
				width: `calc(${widthPct}% - 2px)`,
				"min-width": `min(${MIN_BAR_PX}px, calc(${limitPct - leftPct}% - 2px))`,
			})
			// The label shows from 3.75rem of bar (3rem of text), the short one from two characters'
			// room; the name stays in the tooltip.
			const text = [
				typography(
					h,
					{ size: "xs", truncate: true, className: "hidden px-1.5 leading-6 @min-[3.75rem]:block" },
					[bar.label],
				),
				...(bar.shortLabel === undefined
					? []
					: [
							typography(
								h,
								{
									size: "xs",
									className:
										"hidden text-center leading-6 @min-[1.25rem]:block @min-[3.75rem]:hidden",
									attributes: [h.AriaHidden(true)],
								},
								[bar.shortLabel],
							),
						]),
			]
			const attributes = [
				h.Key(bar.key),
				style,
				...(bar.id === undefined ? [] : [h.Id(bar.id)]),
				...tooltipTrigger(h, bar.title),
			]
			return [
				bar.onClick === undefined
					? h.div(
							[
								...attributes,
								h.Class(cn(BAR_CLASS, BAR_TONE[bar.tone], FOCUS_CLASS)),
								// Read-only bars still reach the keyboard and a screen reader, named by their tooltip.
								h.Role("img"),
								h.Tabindex(isTabStop ? 0 : -1),
								h.AriaLabel(bar.title),
							],
							text,
						)
					: pressable(
							h,
							{
								onClick: bar.onClick,
								label: bar.title,
								className: cn(
									BAR_CLASS,
									BAR_TONE[bar.tone],
									"hover:border-border-strong active:border-border-strong",
								),
								attributes,
							},
							text,
						),
			]
		},
	})

/**
 * The timeline: a header of days, then one row per lane (label column, bars track), ruled by day,
 * with a now line when `nowMs` is inside the range. Scrolls sideways under a phone's width.
 */
export const shiftTimeline = <M>(
	h: HtmlBuilder<M>,
	options: Readonly<{
		fromMs: number
		toMs: number
		timeZone: string
		nowMs: number
		rows: ReadonlyArray<TimelineRow<M>>
		ariaLabel: string
		/** Read out in place of the now line, which is drawn only ("Now, Tue 10 Nov, 11:30"). */
		nowLabel?: string
		/** Names the axis's zone in the label column's header ("Europe/Berlin"). */
		zoneLabel?: string
		/** A key under the timeline for the bar tones it uses. */
		legend?: ReadonlyArray<Readonly<{ tone: TimelineBarTone; label: string }>>
	}>,
): Html => {
	const { fromMs, toMs } = options
	const days = timelineDays(fromMs, toMs, options.timeZone)
	const now = placeBar(fromMs, toMs, options.nowMs, options.nowMs + 1)
	const rules = h.div(
		[h.AriaHidden(true), h.Class("pointer-events-none absolute inset-0")],
		Arr.map(days, (day) =>
			h.div(
				[
					h.Key(`rule-${day.startMs}`),
					...(day.isWeekend ? [h.DataAttribute("weekend", "true")] : []),
					h.Class(
						cn(
							"absolute inset-y-0 border-l border-border-subtle",
							day.isWeekend && "bg-surface-sunken",
						),
					),
					h.Style({ left: `${day.leftPct}%`, width: `${day.widthPct}%` }),
				],
				[],
			),
		),
	)
	const nowLine = Option.match(now, {
		onNone: () => [],
		onSome: ({ leftPct }) => [
			h.div(
				[
					h.Key("now"),
					h.DataAttribute("slot", "timeline-now"),
					h.AriaHidden(true),
					h.Class("pointer-events-none absolute inset-y-0 w-px bg-primary"),
					h.Style({ left: `${leftPct}%` }),
				],
				[],
			),
		],
	})
	const header = h.div(
		[h.Class("flex border-b"), h.Role("row")],
		[
			h.div(
				[h.Class(cn(LABEL_COLUMN, "flex items-center")), h.Role("columnheader")],
				[
					h.span([h.Class("sr-only")], ["Lane"]),
					...(options.zoneLabel === undefined
						? []
						: [
								typography(
									h,
									{ size: "2xs", tone: "muted", truncate: true, className: "block" },
									[options.zoneLabel],
								),
							]),
				],
			),
			// One header for the track, as each row has one cell for it; the days label it visually.
			h.div(
				[h.Class("relative h-8 grow"), h.Role("columnheader"), h.AriaLabel("Shifts")],
				Arr.map(days, (day, index) =>
					h.div(
						[
							h.Key(`day-${day.startMs}`),
							h.Class(
								"@container absolute inset-y-0 overflow-hidden border-l border-border-subtle",
							),
							h.Style({ left: `${day.leftPct}%`, width: `${day.widthPct}%` }),
						],
						[
							// Read out in full; the two drawn forms below shorten or hide it by the day's width.
							h.span([h.Class("sr-only")], [day.label]),
							// "Tue 10" where a day is wide enough, else the weekday's letter over the date.
							typography(
								h,
								{
									size: "xs",
									tone: "muted",
									numeric: true,
									truncate: true,
									className: "hidden px-1.5 py-1.5 @min-[3.5rem]:block",
									attributes: [h.AriaHidden(true)],
								},
								[`${day.weekday} ${day.dayOfMonth}`],
							),
							vstack(
								h,
								{
									gap: "0",
									align: "center",
									justify: "center",
									className: "h-full @min-[3.5rem]:hidden",
									attributes: [h.AriaHidden(true)],
								},
								[
									typography(h, { size: "2xs", tone: "faint", className: "leading-3" }, [
										Str.slice(0, 1)(day.weekday),
									]),
									typography(
										h,
										{
											size: "2xs",
											tone: "muted",
											numeric: true,
											// Days too narrow for two digits date only the first day and each Monday.
											className:
												index === 0 || day.weekday === "Mon"
													? "leading-3"
													: "invisible leading-3 @min-[1.25rem]:visible",
										},
										[String(day.dayOfMonth)],
									),
								],
							),
						],
					),
				),
			),
		],
	)
	const rowView = (row: TimelineRow<M>): Html =>
		h.div(
			[h.Key(row.key), h.Class("flex border-b last:border-b-0"), h.Role("row")],
			[
				vstack(
					h,
					{
						gap: "0",
						justify: "center",
						className: cn(LABEL_COLUMN, "py-1.5"),
						attributes: [h.Role("rowheader")],
					},
					[
						typography(h, { size: "xs", weight: "medium", truncate: true }, [row.label]),
						...(row.detail === undefined
							? []
							: [typography(h, { size: "2xs", tone: "muted", truncate: true }, [row.detail])]),
					],
				),
				h.div(
					[h.Class("relative h-8 grow"), h.Role("cell")],
					// Bars wholly outside the range draw nothing, so they count as none.
					row.emptyText !== undefined &&
						!Arr.some(row.bars, (bar) =>
							Option.isSome(placeBar(fromMs, toMs, bar.startMs, bar.endMs)),
						)
						? [
								typography(
									h,
									{ size: "xs", tone: "faint", className: "block px-2 leading-8" },
									[row.emptyText],
								),
							]
						: Arr.flatMap(row.bars, (bar) =>
								barView(
									h,
									fromMs,
									toMs,
									bar,
									barRoomPct(fromMs, toMs, row.bars, bar),
									row.isTabStop ?? true,
								),
							),
				),
			],
		)
	const legend = Arr.map(options.legend ?? [], (entry) =>
		hstack(h, { gap: "1.5", as: "span", attributes: [h.Key(entry.label)] }, [
			h.span([h.AriaHidden(true), h.Class(cn("size-3 rounded-xs border", BAR_TONE[entry.tone]))], []),
			typography(h, { size: "xs", tone: "muted" }, [entry.label]),
		]),
	)
	const frame = h.div(
		[h.Class("@container overflow-x-auto rounded-md border"), h.DataAttribute("slot", "shift-timeline")],
		[
			h.div(
				[
					// Fits a frame from 30rem; a narrower one (a phone) scrolls a 45rem track sideways.
					h.Class("relative min-w-[45rem] @min-[30rem]:min-w-0"),
					h.Role("table"),
					h.AriaLabel(options.ariaLabel),
				],
				[
					...(options.nowLabel === undefined || Option.isNone(now)
						? []
						: [h.p([h.Class("sr-only")], [options.nowLabel])]),
					header,
					h.div(
						[h.Class("relative")],
						[
							h.div(
								[
									h.Class(
										"pointer-events-none absolute inset-y-0 right-0 left-32 @2xl:left-40",
									),
								],
								[rules, ...nowLine],
							),
							...Arr.map(options.rows, rowView),
						],
					),
				],
			),
		],
	)
	return legend.length === 0
		? frame
		: vstack(h, { gap: "2" }, [frame, hstack(h, { gap: "4", wrap: true }, legend)])
}
