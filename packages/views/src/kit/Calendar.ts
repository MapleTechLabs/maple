// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Command, UiSchema } from "effect/ui"
import { Html, HtmlCommand } from "effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { Number as Num, Array as Arr, Option, Schema, String as Str } from "effect"
import * as Dates from "@maple/views/data/calendar-date"
import {
	CalendarDate,
	DayKey,
	gridWeeks,
	isInGrid,
	isoDay,
	type Model as GridModel,
	moveFocus,
	tabbableDay,
} from "./calendar.helpers"
import { type DayFlags, DAY_NAMES, dayCellClass, dayLabel, MONTH_NAMES } from "./calendar-view.helpers"
import { calendarChevronStyles, calendarClassNames, calendarStyles } from "./calendar.styles"
import { Icon } from "./Icon"

// The single-date month calendar (Effect UI), drawn as `../ui/calendar-view` draws it, with
// react-day-picker's rdp-* classes, labels and keyboard moves. The caller owns the selected day
// (`selected`) and hears `Picked`; the calendar owns the month shown and the focused day.

export { CalendarDate, isoDay } from "./calendar.helpers"

export const CalendarProps = Schema.Struct({
	today: CalendarDate,
	/** The selected day, or null for none. */
	selected: Schema.NullOr(CalendarDate),
	/** `defaultMonth`: any date in the month shown first. Defaults to the selected day, then today. */
	initialMonth: Schema.optional(CalendarDate),
	className: Schema.optional(Schema.String),
})
export type CalendarProps = typeof CalendarProps.Type

export const CalendarModel = Schema.Struct({
	viewYear: Schema.Finite,
	viewMonth: Schema.Finite,
	/** The day keyboard navigation or a click last moved to; it holds the roving tabindex. */
	focused: Schema.NullOr(CalendarDate),
})
export type CalendarModel = typeof CalendarModel.Type

export const CalendarMessage = UiSchema.TaggedEnum({
	ClickedPreviousMonth: {},
	ClickedNextMonth: {},
	ClickedDay: { date: CalendarDate },
	PressedDayKey: { date: CalendarDate, key: DayKey, isShift: Schema.Boolean },
})
export type CalendarMessage = typeof CalendarMessage.Type

/** A day clicked: the day to select, or null when the click clears the selected day. */
export const CalendarEvents = UiSchema.TaggedEnum({ Picked: { date: Schema.NullOr(CalendarDate) } })
export type CalendarEvents = typeof CalendarEvents.Type

/** Each day's button, `.at(isoDay(date))`. */
export const CalendarDayRef = Html.ref("CalendarDay", "button")

const CalendarDef = Html.component({
	name: "Calendar",
	props: CalendarProps,
	model: CalendarModel,
	message: CalendarMessage,
	events: CalendarEvents,
})

/** The Foldkit grid model the shared date helpers read. */
const gridModel = (model: CalendarModel, props: CalendarProps): GridModel => ({
	viewYear: model.viewYear,
	viewMonth: model.viewMonth,
	today: props.today,
	maybeSelected: Option.fromNullishOr(props.selected),
	maybeFocused: Option.fromNullishOr(model.focused),
})

const shownMonth = (model: CalendarModel, months: number): Pick<CalendarModel, "viewYear" | "viewMonth"> => {
	const first = Dates.addMonths(Dates.make(model.viewYear, model.viewMonth, 1), months)
	return { viewYear: first.year, viewMonth: first.month }
}

const NavButton = <M>(h: Html.H<M>, direction: "Previous" | "Next") =>
	h.button
		.attrs({
			"aria-label": `Go to the ${direction} Month`,
			class:
				direction === "Previous"
					? calendarClassNames.button_previous
					: calendarClassNames.button_next,
			type: "button",
		})
		.children(
			Icon(h, direction === "Previous" ? "ChevronLeftIcon" : "ChevronRightIcon", {
				className: cn("rdp-chevron", calendarChevronStyles),
			}),
		)

/** `<Calendar mode="single">`: `Calendar(h, { props: { today, selected }, onEmit: { Picked } })`. */
export const Calendar = CalendarDef.make({
	init: ($) => {
		const month = $.props.initialMonth ?? $.props.selected ?? $.props.today
		return { viewYear: month.year, viewMonth: month.month, focused: null }
	},
	update: {
		ClickedPreviousMonth: ($) => $.evolve(shownMonth($.model, -1)),
		ClickedNextMonth: ($) => $.evolve(shownMonth($.model, 1)),
		// Single mode without `required`: clicking the selected day clears it.
		ClickedDay: ($, { date }) =>
			$.evolve({ focused: date }).emit(
				CalendarEvents.Picked({
					date: $.props.selected !== null && Dates.isEqual($.props.selected, date) ? null : date,
				}),
			),
		PressedDayKey: ($, { date, key, isShift }) => {
			const next = moveFocus(date, key, isShift)
			// react-day-picker only navigates when the day is not in the grid (outside days count).
			const month = isInGrid(gridModel($.model, $.props), next)
				? {}
				: { viewYear: next.year, viewMonth: next.month }
			return $.evolve({ focused: next, ...month }).run(
				HtmlCommand.focus(CalendarDayRef.at(isoDay(next)), () => undefined).pipe(Command.asNoop),
			)
		},
	},
	view: (h, model) => {
		const grid = gridModel(model, h.props)
		const caption = `${MONTH_NAMES[Num.decrement(model.viewMonth)] ?? ""} ${model.viewYear}`
		const tabbable = tabbableDay(grid)
		const flagsOf = (date: CalendarDate): DayFlags => ({
			isOutside: date.month !== model.viewMonth || date.year !== model.viewYear,
			isToday: Dates.isEqual(date, h.props.today),
			isSelected: h.props.selected !== null && Dates.isEqual(h.props.selected, date),
			isTabbable: Dates.isEqual(date, tabbable),
		})
		const dayCell = (date: CalendarDate) => {
			const flags = flagsOf(date)
			const iso = isoDay(date)
			return h.td
				.attrs({
					"aria-selected": flags.isSelected ? "true" : undefined,
					class: dayCellClass(flags),
					"data-day": iso,
					"data-month": flags.isOutside ? Str.slice(0, 7)(iso) : undefined,
					"data-outside": flags.isOutside ? "true" : undefined,
					"data-selected": flags.isSelected ? "true" : undefined,
					"data-today": flags.isToday ? "true" : undefined,
					role: "gridcell",
				})
				.children(
					h.button
						.ref(CalendarDayRef.at(iso))
						.attrs({
							"aria-label": dayLabel(date, flags.isToday, flags.isSelected),
							class: calendarClassNames.day_button,
							tabindex: flags.isTabbable ? "0" : "-1",
							type: "button",
						})
						.on("click", CalendarMessage.ClickedDay({ date }))
						.on(
							"keydown",
							({ key, shift }) =>
								Schema.is(DayKey)(key)
									? CalendarMessage.PressedDayKey({ date, key, isShift: shift })
									: undefined,
							{ preventDefault: true },
						)
						.children(String(date.day)),
				)
		}
		return h.div
			.attrs({
				class: `rdp-root ${cn(calendarStyles, h.props.className)}`,
				"data-mode": "single",
				"data-slot": "calendar",
				lang: "en-US",
			})
			.children(
				h.div.class(calendarClassNames.months).children(
					h.nav
						.attrs({ "aria-label": "Navigation bar", class: calendarClassNames.nav })
						.children(
							NavButton(h, "Previous").on("click", CalendarMessage.ClickedPreviousMonth()),
							NavButton(h, "Next").on("click", CalendarMessage.ClickedNextMonth()),
						),
					h.div.class(calendarClassNames.month).children(
						h.div.class(calendarClassNames.month_caption).children(
							h.span
								.attrs({
									"aria-live": "polite",
									class: calendarClassNames.caption_label,
									role: "status",
								})
								.children(caption),
						),
						h.table
							.attrs({
								"aria-label": caption,
								"aria-multiselectable": "false",
								class: "rdp-month_grid",
								role: "grid",
							})
							.children(
								h.thead.attr("aria-hidden", "true").children(
									h.tr.class("rdp-weekdays").children(
										Arr.map(DAY_NAMES, (name) =>
											h.th
												.attrs({
													"aria-label": name,
													class: calendarClassNames.weekday,
													scope: "col",
												})
												.children(Str.slice(0, 2)(name)),
										),
									),
								),
								h.tbody
									.class("rdp-weeks")
									.children(
										Arr.map(gridWeeks(grid), (week) =>
											h.tr.class("rdp-week").children(Arr.map(week, dayCell)),
										),
									),
							),
					),
				),
			)
	},
})
