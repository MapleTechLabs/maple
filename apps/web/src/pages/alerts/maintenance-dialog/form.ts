/** The maintenance window dialog's form: its fields, the checks before a save, and the request it sends. */
import { ceil, floor } from "@maple/math"
import {
	AlertMaintenanceWindowName,
	AlertMaintenanceWindowReason,
	AlertRuleId,
	MAX_ALERT_SILENCE_DURATION_MS,
	MaintenanceDurationMinutes,
	MaintenanceStartTime,
	MaintenanceTimeZone,
	MaintenanceWeekday,
} from "@maple/domain/http"
import {
	V2AlertMaintenanceWindow,
	type V2AlertMaintenanceWindowCreateParams,
	type V2AlertMaintenanceWindowUpdateParams,
	type V2AlertSilenceMatchers,
	type V2MaintenanceSchedule,
} from "@maple/domain/http/v2"
import { toEpochMs } from "@maple/ui/lib/time-format"
import { Number as Num, Option, Order, Schema, Array as Arr, String as Str } from "effect"
import { msIso } from "../../../kit/alert-time"
import {
	emptyTypedMatchers,
	hasMatchers,
	matchersFromTyped,
	TypedMatchers,
	typedFromMatchers,
} from "../model/shared/matcher-fields"
import { type SaveRequest, WEEKDAYS } from "../model/shared/maintenance-windows"
import { localInputOf } from "../model/shared/schedule-draft"
import { parseLocalDateTime } from "../silence-dialog/form"

export const ScheduleKind = Schema.Literals(["once", "weekly"])
export type ScheduleKind = typeof ScheduleKind.Type

/** The form's fields: what the dialog edits, and the window it edits (`null` for a new one). */
export const Form = Schema.Struct({
	/** The window being edited, as loaded: an edit sends only what differs from it. */
	editing: Schema.NullOr(V2AlertMaintenanceWindow),
	name: Schema.String,
	reason: Schema.String,
	typed: TypedMatchers,
	/** Rules the window names; picked from the rules the hub has synced. */
	ruleIds: Schema.Array(AlertRuleId),
	kind: ScheduleKind,
	/** A one-off window's start and end, as `datetime-local` values in `timeZone`. */
	startsAt: Schema.String,
	endsAt: Schema.String,
	days: Schema.Array(MaintenanceWeekday),
	/** `HH:MM`, read in `timeZone`. */
	startTime: Schema.String,
	durationMinutes: Schema.String,
	timeZone: Schema.String,
	excludeFromBaselines: Schema.Boolean,
	enabled: Schema.Boolean,
	/** The wall clock when the dialog opened: a one-off end is checked against it. */
	nowMs: Schema.Number,
})
export type Form = typeof Form.Type

export const DEFAULT_START_TIME = "02:00"
export const DEFAULT_DURATION_MINUTES = "120"

export const ruleMenuIdOf = (id: string): string => `${id}-rules`
export const zonePickerIdOf = (id: string): string => `${id}-zone`

/** The picker's zones: the browser's list, plus `UTC` (which it leaves out) and the form's own zone. */
export const zoneItems = (zones: ReadonlyArray<string>, timeZone: string): ReadonlyArray<string> =>
	Arr.sort(Arr.dedupe(Arr.filter([...zones, "UTC", timeZone], Str.isNonEmpty)), Order.String)

// The limits the API's schemas hold.

const isName = Schema.is(AlertMaintenanceWindowName)
const isReason = Schema.is(AlertMaintenanceWindowReason)
const isStartTime = Schema.is(MaintenanceStartTime)
const isDuration = Schema.is(MaintenanceDurationMinutes)
const isZone = Schema.is(MaintenanceTimeZone)

export const nameError = (name: string): Option.Option<string> =>
	Str.isEmpty(Str.trim(name))
		? Option.some("Name the window")
		: isName(Str.trim(name))
			? Option.none()
			: Option.some("Keep the name to 120 characters")

export const reasonError = (reason: string): Option.Option<string> =>
	Str.isEmpty(Str.trim(reason)) || isReason(Str.trim(reason))
		? Option.none()
		: Option.some("Keep the reason to 400 characters")

export const matchersOf = (model: Pick<Form, "typed" | "ruleIds">) => ({
	...matchersFromTyped(model.typed),
	...(model.ruleIds.length === 0 ? undefined : { rule_ids: model.ruleIds }),
})

export const matchersError = (model: Pick<Form, "typed" | "ruleIds">): Option.Option<string> =>
	hasMatchers(matchersOf(model)) ? Option.none() : Option.some("Pick a rule or fill in at least one field")

export const zoneError = (zone: string): Option.Option<string> =>
	isZone(zone) ? Option.none() : Option.some("Pick a time zone from the list")

export const startsAtError = (model: Pick<Form, "startsAt" | "timeZone">): Option.Option<string> =>
	Option.isSome(parseLocalDateTime(model.startsAt, model.timeZone))
		? Option.none()
		: Option.some("Pick a start date and time")

/** A new or rescheduled window must end ahead of now; an edit that keeps the schedule need not. */
export const endsAtError = (
	model: Pick<Form, "startsAt" | "endsAt" | "timeZone" | "nowMs">,
	requiresFuture = true,
): Option.Option<string> =>
	Option.match(parseLocalDateTime(model.endsAt, model.timeZone), {
		onNone: () => Option.some("Pick an end date and time"),
		onSome: (endMs) =>
			Option.match(parseLocalDateTime(model.startsAt, model.timeZone), {
				onNone: () => Option.none(),
				onSome: (startMs) =>
					endMs <= startMs
						? Option.some("End the window after it starts")
						: Num.subtract(endMs, startMs) > MAX_ALERT_SILENCE_DURATION_MS
							? Option.some("A one-off window can last at most 30 days")
							: requiresFuture && endMs <= model.nowMs
								? Option.some("Pick an end in the future")
								: Option.none(),
			}),
	})

export const daysError = (days: ReadonlyArray<MaintenanceWeekday>): Option.Option<string> =>
	days.length === 0 ? Option.some("Pick at least one day") : Option.none()

export const startTimeError = (startTime: string): Option.Option<string> =>
	isStartTime(startTime) ? Option.none() : Option.some("Enter a time as HH:MM")

/** The duration as a whole number of minutes; none when it is not one. */
export const durationOf = (raw: string): Option.Option<number> => {
	const trimmed = Str.trim(raw)
	return /^\d+$/.test(trimmed) ? Option.some(Number(trimmed)) : Option.none()
}

export const durationError = (raw: string): Option.Option<string> =>
	Option.exists(durationOf(raw), isDuration)
		? Option.none()
		: Option.some("Enter 5 to 10080 minutes (7 days)")

// An edit sends only what changed, so a window that already ran or names a deleted
// rule can still be renamed (the API checks a schedule or matchers whenever they are sent).

const weekOrder = (days: ReadonlyArray<MaintenanceWeekday>): ReadonlyArray<MaintenanceWeekday> =>
	Arr.map(
		Arr.filter(WEEKDAYS, (day) => days.includes(day.value)),
		(day) => day.value,
	)

/** The dialog edits one-off times to the minute, so seconds from an API-created window never count as a change. */
const minuteOf = (iso: string): number => floor(Num.divideUnsafe(toEpochMs(iso), 60_000))

const scheduleKey = (schedule: V2MaintenanceSchedule): string =>
	schedule.type === "once"
		? `once|${minuteOf(schedule.starts_at)}|${minuteOf(schedule.ends_at)}`
		: `weekly|${schedule.time_zone}|${Arr.join(weekOrder(schedule.days), ",")}|${schedule.start_time}|${schedule.duration_minutes}`

const sorted = (values: ReadonlyArray<string> | undefined): string =>
	Arr.join(Arr.sort(values ?? [], Order.String), ",")

const matchersKey = (matchers: V2AlertSilenceMatchers): string =>
	Arr.join(
		[
			sorted(matchers.rule_ids),
			sorted(matchers.services),
			sorted(matchers.tags),
			sorted(matchers.environments),
		],
		"|",
	)

/** The form's schedule differs from the loaded window's (always true for a new window). */
export const isScheduleChanged = (model: Form): boolean => {
	const editing = model.editing
	return (
		editing === null ||
		Option.match(scheduleOf(model), {
			onNone: () => true,
			onSome: (schedule) => scheduleKey(schedule) !== scheduleKey(editing.schedule),
		})
	)
}

/** The fields of `payload` that differ from the loaded window. */
const changedFields = (
	window: V2AlertMaintenanceWindow,
	payload: V2AlertMaintenanceWindowCreateParams,
): V2AlertMaintenanceWindowUpdateParams => ({
	...(payload.name === window.name ? undefined : { name: payload.name }),
	...((payload.reason ?? null) === window.reason ? undefined : { reason: payload.reason ?? null }),
	...(matchersKey(payload.matchers) === matchersKey(window.matchers)
		? undefined
		: { matchers: payload.matchers }),
	...(scheduleKey(payload.schedule) === scheduleKey(window.schedule)
		? undefined
		: { schedule: payload.schedule }),
	...(payload.exclude_from_baselines === window.exclude_from_baselines
		? undefined
		: { exclude_from_baselines: payload.exclude_from_baselines }),
	...(payload.enabled === window.enabled ? undefined : { enabled: payload.enabled }),
})

/** Every field's error, in form order, for the checks the schedule kind applies. */
export const formErrors = (model: Form): ReadonlyArray<string> =>
	Arr.getSomes([
		nameError(model.name),
		matchersError(model),
		...(model.kind === "once"
			? [startsAtError(model), endsAtError(model, isScheduleChanged(model))]
			: [daysError(model.days), startTimeError(model.startTime), durationError(model.durationMinutes)]),
		zoneError(model.timeZone),
		reasonError(model.reason),
	])

const scheduleOf = (model: Form): Option.Option<V2MaintenanceSchedule> =>
	model.kind === "once"
		? Option.zipWith(
				parseLocalDateTime(model.startsAt, model.timeZone),
				parseLocalDateTime(model.endsAt, model.timeZone),
				(startMs, endMs): V2MaintenanceSchedule => ({
					type: "once",
					starts_at: msIso(startMs),
					ends_at: msIso(endMs),
				}),
			)
		: Option.map(durationOf(model.durationMinutes), (duration): V2MaintenanceSchedule => ({
				type: "weekly",
				time_zone: model.timeZone,
				days: Arr.map(
					Arr.filter(WEEKDAYS, (day) => model.days.includes(day.value)),
					(day) => day.value,
				),
				start_time: model.startTime,
				duration_minutes: duration,
			}))

const fullPayloadOf = (model: Form): Option.Option<V2AlertMaintenanceWindowCreateParams> =>
	Option.map(scheduleOf(model), (schedule) => ({
		name: Str.trim(model.name),
		reason: Str.isEmpty(Str.trim(model.reason)) ? null : Str.trim(model.reason),
		matchers: matchersOf(model),
		schedule,
		exclude_from_baselines: model.excludeFromBaselines,
		enabled: model.enabled,
	}))

/** What the form saves: a new window in full, an edit only the fields it changed. */
export const requestOf = (model: Form): Option.Option<SaveRequest> => {
	const editing = model.editing
	if (formErrors(model).length > 0) return Option.none()
	return Option.map(fullPayloadOf(model), (payload): SaveRequest =>
		editing === null
			? { _tag: "Create", payload }
			: { _tag: "Update", id: editing.id, payload: changedFields(editing, payload) },
	)
}

const HOUR_MS = Num.multiply(60, 60_000)

/** A new window: weekly at 02:00 for two hours, or once from the next full hour, in `timeZone`. */
export const newForm = (nowMs: number, timeZone: string): Form => {
	const nextHourMs = Num.multiply(ceil(Num.divideUnsafe(Num.increment(nowMs), HOUR_MS)), HOUR_MS)
	return {
		editing: null,
		name: "",
		reason: "",
		typed: emptyTypedMatchers,
		ruleIds: [],
		kind: "weekly",
		startsAt: localInputOf(nextHourMs, timeZone),
		endsAt: localInputOf(Num.sum(nextHourMs, Num.multiply(2, HOUR_MS)), timeZone),
		days: [],
		startTime: DEFAULT_START_TIME,
		durationMinutes: DEFAULT_DURATION_MINUTES,
		timeZone,
		excludeFromBaselines: true,
		enabled: true,
		nowMs,
	}
}

/** A saved window; a one-off one reads in the viewer's zone, a weekly one in its own. */
export const editForm = (window: V2AlertMaintenanceWindow, nowMs: number, timeZone: string): Form => {
	const schedule = window.schedule
	const zone = schedule.type === "weekly" ? schedule.time_zone : timeZone
	return {
		editing: window,
		name: window.name,
		reason: window.reason ?? "",
		typed: typedFromMatchers(window.matchers),
		ruleIds: window.matchers.rule_ids ?? [],
		kind: schedule.type,
		startsAt: schedule.type === "once" ? localInputOf(toEpochMs(schedule.starts_at), zone) : "",
		endsAt: schedule.type === "once" ? localInputOf(toEpochMs(schedule.ends_at), zone) : "",
		days: schedule.type === "weekly" ? schedule.days : [],
		startTime: schedule.type === "weekly" ? schedule.start_time : DEFAULT_START_TIME,
		durationMinutes:
			schedule.type === "weekly" ? String(schedule.duration_minutes) : DEFAULT_DURATION_MINUTES,
		timeZone: zone,
		excludeFromBaselines: window.exclude_from_baselines,
		enabled: window.enabled,
		nowMs,
	}
}

/** The form in a new zone: a one-off window stores instants, so it re-reads the same instants. */
export const inZone = (form: Form, zone: string): Form => {
	const shift = (value: string): string =>
		form.kind === "once"
			? Option.match(parseLocalDateTime(value, form.timeZone), {
					onNone: () => value,
					onSome: (ms) => localInputOf(ms, zone),
				})
			: value
	return { ...form, timeZone: zone, startsAt: shift(form.startsAt), endsAt: shift(form.endsAt) }
}
