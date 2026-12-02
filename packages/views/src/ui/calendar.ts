import { Effect, Option, Schema } from "effect"
import { Command, type Update } from "foldkit"
import * as Calendar from "@maple/views/data/calendar-date"
import * as Dom from "foldkit/dom"
import { defineMessageUnion } from "@maple/views/data/tagged-union"
import { firstOfView, CalendarDate, Model, isInGrid, moveFocus, DayKey, isoDay } from "./calendar.helpers"
export {
	tabbableDay,
	CalendarDate,
	Model,
	isInGrid,
	gridWeeks,
	moveFocus,
	DayKey,
	isoDay,
} from "./calendar.helpers"

export interface InitConfig {
	readonly today: CalendarDate
	/** `defaultMonth`: any date in the month shown first. Defaults to the selected day, then today. */
	readonly month?: CalendarDate
	readonly selected?: CalendarDate
}

export const init = (config: InitConfig): Model => {
	const month = config.month ?? config.selected ?? config.today
	return {
		viewYear: month.year,
		viewMonth: month.month,
		today: config.today,
		maybeSelected: Option.fromNullishOr(config.selected),
		maybeFocused: Option.none(),
	}
}

export const Message = /* @__PURE__ */ defineMessageUnion({
	ClickedPreviousMonth: {},
	ClickedNextMonth: {},
	ClickedDay: { date: CalendarDate },
	PressedDayKey: { date: CalendarDate, key: DayKey, isShift: Schema.Boolean },
	CompletedFocusDay: {},
})
export type Message = typeof Message.Type

/** Moves DOM focus to a day button after the render that shows it. */
export const FocusDay = /* @__PURE__ */ Command.define("FocusDay", {
	args: { day: Schema.String },
	messages: [Message.CompletedFocusDay],
	execute: ({ day }) =>
		Dom.focus(`td[data-day="${day}"] > button`).pipe(
			Effect.ignore,
			Effect.as(Message.CompletedFocusDay()),
		),
})

type UpdateReturn = Update.Return<Model, Message>

const showMonth = (model: Model, date: CalendarDate): Model => ({
	...model,
	viewYear: date.year,
	viewMonth: date.month,
})

export const update = (model: Model, message: Message): UpdateReturn =>
	Message.match<UpdateReturn>(message, {
		ClickedPreviousMonth: () => ({ model: showMonth(model, Calendar.addMonths(firstOfView(model), -1)) }),
		ClickedNextMonth: () => ({ model: showMonth(model, Calendar.addMonths(firstOfView(model), 1)) }),
		// Single mode without `required`: clicking the selected day clears it.
		ClickedDay: ({ date }) => ({
			model: {
				...model,
				maybeFocused: Option.some(date),
				maybeSelected: Option.exists(model.maybeSelected, (selected) =>
					Calendar.isEqual(selected, date),
				)
					? Option.none()
					: Option.some(date),
			},
		}),
		PressedDayKey: ({ date, key, isShift }) => {
			const next = moveFocus(date, key, isShift)
			const moved = { ...model, maybeFocused: Option.some(next) }
			// react-day-picker only navigates when the day is not in the grid (outside days count).
			return {
				model: isInGrid(model, next) ? moved : showMonth(moved, next),
				commands: [FocusDay({ day: isoDay(next) })],
			}
		},
		CompletedFocusDay: () => ({ model }),
	})
