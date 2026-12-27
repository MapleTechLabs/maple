import { Command, Component, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { Button } from "@maple/views/kit/Button"
import { Icon } from "@maple/views/kit/Icon"
import { Input } from "@maple/views/kit/Input"
import { calendarChevronStyles, calendarClassNames, calendarStyles } from "@maple/views/kit/calendar.styles"
import { fieldLabelStyles, fieldStyles } from "@maple/views/kit/field.styles"
import { Number as Num, Array as Arr, Effect, Option, Schema, String as Str } from "effect"
import * as Calendar from "@maple/views/data/calendar-date"
import {
	addToRange,
	appliedRange,
	CalendarDate,
	dayAfterKey,
	focusedDay,
	init as initRange,
	isEndBeforeStart,
	Model as RangeModel,
	shownMonth,
} from "./custom-range"

// The time range picker's custom tab (Effect UI), as `page/kit/custom-range` and its view: a
// two-month range calendar (en-US, rdp-* classes) and two time inputs in the zone's wall clock.
// It owns its picks and tells its parent the applied range or a cancel.

export const CustomRangeSeed = Schema.Struct({
	startTime: Schema.NullOr(Schema.String),
	endTime: Schema.NullOr(Schema.String),
	timeZone: Schema.String,
	today: CalendarDate,
	lastDay: CalendarDate,
})
export type CustomRangeSeed = typeof CustomRangeSeed.Type

export const CustomRangeEvents = UiSchema.TaggedEnum({
	AppliedRange: { startTime: Schema.String, endTime: Schema.String },
	CancelledRange: {},
})

const CustomRangeMessage = UiSchema.TaggedEnum({
	ClickedPreviousMonth: {},
	ClickedNextMonth: {},
	ClickedDay: { date: CalendarDate },
	MovedToDay: { date: CalendarDate },
	ChangedStartTime: { value: Schema.String },
	ChangedEndTime: { value: Schema.String },
	ClickedApply: {},
	ClickedCancel: {},
})
type CustomRangeMessage = typeof CustomRangeMessage.Type

const CustomRangeDef = Html.component({
	name: "CustomRange",
	/** Read at mount: key the child on the seed to start it over. */
	props: Schema.Struct({ initialSeed: CustomRangeSeed }),
	model: RangeModel,
	message: CustomRangeMessage,
	events: CustomRangeEvents,
})

const DAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"]
const MONTH_NAMES = [
	"January",
	"February",
	"March",
	"April",
	"May",
	"June",
	"July",
	"August",
	"September",
	"October",
	"November",
	"December",
]

const ordinal = (day: number): string =>
	Num.remainder(day, 100) >= 11 && Num.remainder(day, 100) <= 13
		? `${day}th`
		: `${day}${["th", "st", "nd", "rd"][Num.remainder(day, 10)] ?? "th"}`

/** A day button's label: date-fns `PPPP`, plus "Today, " and ", selected" by modifier. */
const dayLabel = (date: CalendarDate, isToday: boolean, isSelected: boolean): string =>
	`${isToday ? "Today, " : ""}${Calendar.dayOfWeek(date)}, ${MONTH_NAMES[Num.decrement(date.month)] ?? ""} ${ordinal(date.day)}, ${date.year}${isSelected ? ", selected" : ""}`

/** One month's weeks, Sunday first, outside days included. */
const monthWeeks = (first: CalendarDate): ReadonlyArray<ReadonlyArray<CalendarDate>> => {
	const start = Calendar.startOfWeek(first, "Sunday")
	const end = Calendar.endOfWeek(Calendar.lastOfMonth(first), "Sunday")
	const weekCount = Num.divideUnsafe(Num.increment(Calendar.daysUntil(start, end)), 7)
	return Arr.makeBy(weekCount, (week) =>
		Arr.makeBy(7, (day) => Calendar.addDays(start, Num.sum(Num.multiply(week, 7), day))),
	)
}

type DayFlags = Readonly<{
	isDisabled: boolean
	isOutside: boolean
	isToday: boolean
	isSelected: boolean
	isRangeStart: boolean
	isRangeEnd: boolean
	isRangeMiddle: boolean
	isTabbable: boolean
}>

const flagsOf = (
	model: RangeModel,
	month: CalendarDate,
	date: CalendarDate,
	tabbable: CalendarDate,
): DayFlags => {
	const from = Option.getOrNull(model.maybeFrom)
	const to = Option.getOrNull(model.maybeTo)
	const isComplete = from !== null && to !== null
	const isSelected =
		from !== null &&
		(to === null
			? Calendar.isEqual(date, from)
			: Calendar.isAfterOrEqual(date, from) && Calendar.isBeforeOrEqual(date, to))
	const isOutside = date.month !== month.month || date.year !== month.year
	return {
		isDisabled: Calendar.isAfter(date, model.lastDay),
		isOutside,
		isToday: Calendar.isEqual(date, model.today),
		isSelected,
		isRangeStart: isComplete && Calendar.isEqual(date, from),
		isRangeEnd: isComplete && Calendar.isEqual(date, to),
		isRangeMiddle: isComplete && Calendar.isAfter(date, from) && Calendar.isBefore(date, to),
		isTabbable: !isOutside && Calendar.isEqual(date, tabbable),
	}
}

/** The day class joined with each active modifier's class, in modifier order. */
const dayCellClass = (flags: DayFlags): string =>
	Arr.join(
		[
			calendarClassNames.day,
			...(flags.isDisabled ? ["rdp-disabled"] : []),
			...(flags.isOutside ? [calendarClassNames.outside] : []),
			...(flags.isToday ? [calendarClassNames.today] : []),
			...(flags.isSelected ? ["rdp-selected"] : []),
			...(flags.isRangeStart ? [calendarClassNames.range_start] : []),
			...(flags.isRangeEnd ? [calendarClassNames.range_end] : []),
			...(flags.isRangeMiddle ? [calendarClassNames.range_middle] : []),
		],
		" ",
	)

const isoOf = (date: CalendarDate): string =>
	`${date.year}-${Str.padStart(2, "0")(String(date.month))}-${Str.padStart(2, "0")(String(date.day))}`

/** Focus follows the arrow keys once the calendar shows the day. */
export const FocusCalendarDay = Command.make(
	"customRange/FocusDay",
	{ args: { day: Schema.String }, mode: "switch" },
	({ day }) =>
		Effect.sync(() => {
			document
				.querySelector<HTMLElement>(
					`[data-slot="calendar"] [data-day="${day}"]:not([data-outside]) button`,
				)
				?.focus()
			return Component.noop
		}),
)

type H = Html.H<CustomRangeMessage>

const DayCell = (h: H, model: RangeModel, date: CalendarDate, flags: DayFlags) => {
	const dayButton = h.button
		.attrs({
			"aria-label": dayLabel(date, flags.isToday, flags.isSelected),
			class: calendarClassNames.day_button,
			tabindex: flags.isTabbable ? "0" : "-1",
			type: "button",
		})
		.disabled(flags.isDisabled)
		.children(String(date.day))
	return h.td
		.attrs({
			role: "gridcell",
			"aria-selected": flags.isSelected ? "true" : undefined,
			class: dayCellClass(flags),
			"data-day": isoOf(date),
			"data-month": flags.isOutside ? Str.slice(0, 7)(isoOf(date)) : undefined,
			"data-outside": flags.isOutside ? "true" : undefined,
			"data-selected": flags.isSelected ? "true" : undefined,
			"data-disabled": flags.isDisabled ? "true" : undefined,
			"data-today": flags.isToday ? "true" : undefined,
		})
		.children(
			flags.isDisabled
				? dayButton
				: dayButton
						.on("click", CustomRangeMessage.ClickedDay({ date }))
						.on(
							"keydown",
							({ key, alt, ctrl, meta }) =>
								alt || ctrl || meta
									? undefined
									: Option.getOrUndefined(
											Option.map(dayAfterKey(model, date, key), (moved) =>
												CustomRangeMessage.MovedToDay({ date: moved }),
											),
										),
							{ preventDefault: true },
						),
		)
}

const NavButton = (h: H, direction: "Previous" | "Next") =>
	h.button
		.attrs({
			"aria-label": `Go to the ${direction} Month`,
			class:
				direction === "Previous"
					? calendarClassNames.button_previous
					: calendarClassNames.button_next,
			type: "button",
		})
		.on(
			"click",
			direction === "Previous"
				? CustomRangeMessage.ClickedPreviousMonth()
				: CustomRangeMessage.ClickedNextMonth(),
		)
		.children(
			Icon(h, direction === "Previous" ? "ChevronLeftIcon" : "ChevronRightIcon", {
				className: cn("rdp-chevron", calendarChevronStyles),
			}),
		)

const MonthGrid = (h: H, model: RangeModel, first: CalendarDate, tabbable: CalendarDate) => {
	const caption = `${MONTH_NAMES[Num.decrement(first.month)] ?? ""} ${first.year}`
	return h.div.class(calendarClassNames.month).children(
		h.div
			.class(calendarClassNames.month_caption)
			.children(
				h.span
					.attrs({ "aria-live": "polite", class: calendarClassNames.caption_label, role: "status" })
					.children(caption),
			),
		h.table
			.attrs({
				"aria-label": caption,
				"aria-multiselectable": "true",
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
						Arr.map(monthWeeks(first), (week) =>
							h.tr
								.class("rdp-week")
								.children(
									Arr.map(week, (date) =>
										DayCell(h, model, date, flagsOf(model, first, date, tabbable)),
									),
								),
						),
					),
			),
	)
}

/** The focus target: the day last moved to, the start day, then today, whichever is shown; else the 1st. */
const tabbableOf = (model: RangeModel, first: CalendarDate): CalendarDate => {
	const last = Calendar.lastOfMonth(Calendar.addMonths(first, 1))
	const isShown = (date: CalendarDate) =>
		Calendar.isAfterOrEqual(date, first) &&
		Calendar.isBeforeOrEqual(date, last) &&
		!Calendar.isAfter(date, model.lastDay)
	return Option.getOrElse(
		Option.firstSomeOf([
			Option.filter(model.maybeFocused, isShown),
			Option.filter(model.maybeFrom, isShown),
			Option.filter(Option.some(model.today), isShown),
		]),
		() => first,
	)
}

const TimeField = (
	h: H,
	id: string,
	label: string,
	value: string,
	isInvalid: boolean,
	toMessage: (value: string) => CustomRangeMessage,
) =>
	h.div
		.attrs({
			"data-slot": "field",
			class: cn(fieldStyles, "flex-1 items-stretch gap-1"),
			"data-filled": "",
		})
		.children(
			h.label
				.attrs({
					id: `${id}-label`,
					for: id,
					"data-slot": "field-label",
					class: cn(fieldLabelStyles, "font-normal text-xs text-muted-foreground sm:text-xs"),
					"data-filled": "",
				})
				.children(label),
			Input(h, {
				id,
				type: "time",
				className: "font-mono",
				fieldState: {
					isInvalid,
					isDirty: false,
					isFilled: value !== "",
					isFocused: false,
					isTouched: false,
				},
			})
				.value(value)
				.attr("aria-labelledby", `${id}-label`)
				.on("input", ({ value: typed }) => toMessage(typed)),
		)

export const CustomRange = CustomRangeDef.make({
	init: ($) => initRange($.props.initialSeed),
	update: {
		ClickedPreviousMonth: ($) => shownMonth($.model, -1),
		ClickedNextMonth: ($) => shownMonth($.model, 1),
		ClickedDay: ($, { date }) =>
			$.evolve({ ...addToRange($.model, date), maybeFocused: Option.some(date) }),
		MovedToDay: ($, { date }) =>
			$.evolve(focusedDay($.model, date)).run(FocusCalendarDay.make({ day: isoOf(date) })),
		ChangedStartTime: ($, { value }) => $.evolve({ startInput: value }),
		ChangedEndTime: ($, { value }) => $.evolve({ endInput: value }),
		ClickedApply: ($) =>
			Option.match(appliedRange($.model), {
				onNone: () => $.model,
				onSome: (range) => $.emit(CustomRangeEvents.AppliedRange(range)),
			}),
		ClickedCancel: ($) => $.emit(CustomRangeEvents.CancelledRange()),
	},
	view: (h, model) => {
		const first = Calendar.make(model.viewYear, model.viewMonth, 1)
		const tabbable = tabbableOf(model, first)
		const isValidRange = Option.isSome(appliedRange(model))
		return h.div.class("flex flex-col gap-4").children(
			h.div.class("flex gap-4").children(
				h.div
					.attrs({
						class: `rdp-root ${cn(calendarStyles)}`,
						"data-mode": "range",
						"data-multiple-months": "true",
						"data-slot": "calendar",
						lang: "en-US",
					})
					.children(
						h.div
							.class(calendarClassNames.months)
							.children(
								h.nav
									.attrs({ "aria-label": "Navigation bar", class: calendarClassNames.nav })
									.children(NavButton(h, "Previous"), NavButton(h, "Next")),
								MonthGrid(h, model, first, tabbable),
								MonthGrid(h, model, Calendar.addMonths(first, 1), tabbable),
							),
					),
			),
			h.div.class("flex gap-4 items-end").children(
				TimeField(h, "custom-range-start", "Start time", model.startInput, false, (value) =>
					CustomRangeMessage.ChangedStartTime({ value }),
				),
				TimeField(
					h,
					"custom-range-end",
					"End time",
					model.endInput,
					isEndBeforeStart(model),
					(value) => CustomRangeMessage.ChangedEndTime({ value }),
				),
			),
			h.div
				.class("flex justify-end gap-2")
				.children(
					Button(h, { variant: "ghost", size: "sm" }, ["Cancel"]).on(
						"click",
						CustomRangeMessage.ClickedCancel(),
					),
					Button(h, { size: "sm", isDisabled: !isValidRange }, ["Apply"]).on(
						"click",
						CustomRangeMessage.ClickedApply(),
					),
				),
		)
	},
})
