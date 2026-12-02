import { cn } from "@maple/ui/lib/utils"
import { calendarChevronStyles, calendarClassNames, calendarStyles } from "./calendar.styles"
import { Option, Schema, Array as Arr, String as Str } from "effect"
import * as Calendar from "@maple/views/data/calendar-date"
import type { Html, HtmlBuilder } from "foldkit/html"
import { defineView } from "foldkit/submodel"
import { type CalendarDate, DayKey, gridWeeks, isoDay, Message, type Model, tabbableDay } from "./calendar"
import { icon } from "./icon"
import { dayLabel, MONTH_NAMES, dayCellClass, type DayFlags, DAY_NAMES } from "./calendar-view.helpers"
export { dayLabel, MONTH_NAMES, dayCellClass, type DayFlags, DAY_NAMES } from "./calendar-view.helpers"

export interface CalendarViewInputs {
	readonly className?: string
}

const navButton = (h: HtmlBuilder<Message>, direction: "Previous" | "Next"): Html =>
	h.button(
		[
			h.AriaLabel(`Go to the ${direction} Month`),
			h.Class(
				direction === "Previous"
					? calendarClassNames.button_previous
					: calendarClassNames.button_next,
			),
			h.Type("button"),
			h.OnClick(direction === "Previous" ? Message.ClickedPreviousMonth() : Message.ClickedNextMonth()),
		],
		[
			icon(h, direction === "Previous" ? "ChevronLeftIcon" : "ChevronRightIcon", {
				className: cn("rdp-chevron", calendarChevronStyles),
			}),
		],
	)

const toDayKey = (date: CalendarDate) => (key: string, modifiers: { readonly shiftKey: boolean }) =>
	Option.map(Option.liftPredicate(key, Schema.is(DayKey)), (dayKey) =>
		Message.PressedDayKey({ date, key: dayKey, isShift: modifiers.shiftKey }),
	)

const dayCell = (h: HtmlBuilder<Message>, date: CalendarDate, flags: DayFlags): Html =>
	h.td(
		[
			...(flags.isSelected ? [h.AriaSelected(true)] : []),
			h.Attribute("class", dayCellClass(flags)),
			h.DataAttribute("day", isoDay(date)),
			...(flags.isOutside
				? [
						h.DataAttribute("month", Str.slice(0, 7)(isoDay(date))),
						h.DataAttribute("outside", "true"),
					]
				: []),
			...(flags.isSelected ? [h.DataAttribute("selected", "true")] : []),
			...(flags.isToday ? [h.DataAttribute("today", "true")] : []),
			h.Role("gridcell"),
		],
		[
			h.button(
				[
					h.AriaLabel(dayLabel(date, flags.isToday, flags.isSelected)),
					h.Attribute("class", calendarClassNames.day_button),
					h.Attribute("tabindex", flags.isTabbable ? "0" : "-1"),
					h.Type("button"),
					h.OnClick(Message.ClickedDay({ date })),
					h.OnKeyDownPreventDefault(toDayKey(date)),
				],
				[String(date.day)],
			),
		],
	)

const weekdayHeader = (h: HtmlBuilder<Message>, name: string): Html =>
	h.th(
		[h.AriaLabel(name), h.Attribute("class", calendarClassNames.weekday), h.Scope("col")],
		[Str.slice(0, 2)(name)],
	)

export const view = /* @__PURE__ */ defineView<Model, Message, CalendarViewInputs>((model, inputs, h) => {
	const caption = `${MONTH_NAMES[model.viewMonth - 1] ?? ""} ${model.viewYear}`
	const tabbable = tabbableDay(model)
	const flagsOf = (date: CalendarDate): DayFlags => ({
		isOutside: date.month !== model.viewMonth || date.year !== model.viewYear,
		isToday: Calendar.isEqual(date, model.today),
		isSelected: Option.exists(model.maybeSelected, (selected) => Calendar.isEqual(selected, date)),
		isTabbable: Calendar.isEqual(date, tabbable),
	})
	return h.div(
		[
			h.Class(`rdp-root ${cn(calendarStyles, inputs.className)}`),
			h.DataAttribute("mode", "single"),
			h.DataAttribute("slot", "calendar"),
			h.Lang("en-US"),
		],
		[
			h.div(
				[h.Class(calendarClassNames.months)],
				[
					h.nav(
						[h.AriaLabel("Navigation bar"), h.Class(calendarClassNames.nav)],
						[navButton(h, "Previous"), navButton(h, "Next")],
					),
					h.div(
						[h.Class(calendarClassNames.month)],
						[
							h.div(
								[h.Class(calendarClassNames.month_caption)],
								[
									h.span(
										[
											h.AriaLive("polite"),
											h.Class(calendarClassNames.caption_label),
											h.Role("status"),
										],
										[caption],
									),
								],
							),
							h.table(
								[
									h.AriaLabel(caption),
									h.AriaMultiSelectable(false),
									h.Class("rdp-month_grid"),
									h.Role("grid"),
								],
								[
									h.thead(
										[h.AriaHidden(true)],
										[
											h.tr(
												[h.Class("rdp-weekdays")],
												Arr.map(DAY_NAMES, (name) => weekdayHeader(h, name)),
											),
										],
									),
									h.tbody(
										[h.Class("rdp-weeks")],
										Arr.map(gridWeeks(model), (week) =>
											h.tr(
												[h.Class("rdp-week")],
												Arr.map(week, (date) => dayCell(h, date, flagsOf(date))),
											),
										),
									),
								],
							),
						],
					),
				],
			),
		],
	)
})
