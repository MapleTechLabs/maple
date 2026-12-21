import { Number as Num, Array as Arr, DateTime, Option, Schema, String as Str } from "effect"
import { AlertMaintenanceWindowId, IsoDateTimeString, UserId } from "@maple/primitives"
import { HttpTaggedError } from "./error-policy"
import { AlertSilenceMatchers, MAX_ALERT_SILENCE_DURATION_MS } from "./alert-silences"

import {
	AlertMaintenanceScheduleWeekly,
	MAX_MAINTENANCE_WINDOW_NAME_LENGTH,
	MAX_MAINTENANCE_WINDOW_REASON_LENGTH,
	MaintenanceWeekday,
	StoredAlertMaintenanceSchedule,
} from "../alert-maintenance-windows"
export {
	AlertMaintenanceScheduleWeekly,
	MAINTENANCE_MATERIALIZE_HORIZON_MS,
	MAINTENANCE_WEEKDAYS,
	MAX_MAINTENANCE_DURATION_MINUTES,
	MAX_MAINTENANCE_WINDOW_NAME_LENGTH,
	MAX_MAINTENANCE_WINDOW_REASON_LENGTH,
	MIN_MAINTENANCE_DURATION_MINUTES,
	MaintenanceDurationMinutes,
	MaintenanceStartTime,
	MaintenanceTimeZone,
	MaintenanceWeekday,
	StoredAlertMaintenanceSchedule,
} from "../alert-maintenance-windows"

const DAY_MS = Num.multiply(Num.multiply(24, 60), 60_000)

/** `DateTime` parts number weekdays like `Date#getUTCDay`: 0 is Sunday. */
const WEEKDAY_NUMBER = {
	sun: 0,
	mon: 1,
	tue: 2,
	wed: 3,
	thu: 4,
	fri: 5,
	sat: 6,
} as const satisfies Record<MaintenanceWeekday, number>

const checkOnceWindow = (startsAtMs: number, endsAtMs: number): string | true =>
	endsAtMs <= startsAtMs
		? "the window must end after it starts"
		: Num.subtract(endsAtMs, startsAtMs) > MAX_ALERT_SILENCE_DURATION_MS
			? "A one-off maintenance window can last at most 30 days"
			: true

const isoEpochMs = (value: string): number =>
	Option.match(DateTime.make(value), {
		onNone: () => Number.NaN,
		onSome: (dt) => dt.epochMilliseconds,
	})

export const AlertMaintenanceScheduleOnce = Schema.TaggedStruct("once", {
	startsAt: IsoDateTimeString,
	endsAt: IsoDateTimeString,
}).check(
	Schema.makeFilter((window) => checkOnceWindow(isoEpochMs(window.startsAt), isoEpochMs(window.endsAt))),
)

/** A window's schedule on the wire and in documents: one-off times are ISO. */
export const AlertMaintenanceSchedule = Schema.Union([
	AlertMaintenanceScheduleOnce,
	AlertMaintenanceScheduleWeekly,
]).annotate({ identifier: "@maple/AlertMaintenanceSchedule", title: "Alert Maintenance Schedule" })
export type AlertMaintenanceSchedule = typeof AlertMaintenanceSchedule.Type

export const toStoredMaintenanceSchedule = (
	schedule: AlertMaintenanceSchedule,
): StoredAlertMaintenanceSchedule =>
	schedule._tag === "once"
		? { _tag: "once", startsAt: isoEpochMs(schedule.startsAt), endsAt: isoEpochMs(schedule.endsAt) }
		: schedule

const decodeIso = Schema.decodeUnknownSync(IsoDateTimeString)

export const fromStoredMaintenanceSchedule = (
	schedule: StoredAlertMaintenanceSchedule,
): AlertMaintenanceSchedule =>
	schedule._tag === "once"
		? {
				_tag: "once",
				startsAt: decodeIso(DateTime.formatIso(DateTime.makeUnsafe(schedule.startsAt))),
				endsAt: decodeIso(DateTime.formatIso(DateTime.makeUnsafe(schedule.endsAt))),
			}
		: schedule

export interface MaintenanceOccurrence {
	readonly startsAtMs: number
	readonly endsAtMs: number
}

const weeklyOccurrences = (
	schedule: AlertMaintenanceScheduleWeekly,
	fromMs: number,
	toMs: number,
): ReadonlyArray<MaintenanceOccurrence> =>
	Option.match(DateTime.zoneMakeNamed(schedule.timeZone), {
		onNone: () => [],
		onSome: (timeZone) => {
			const durationMs = Num.multiply(schedule.durationMinutes, 60_000)
			const [hour, minute = 0] = Arr.map(Str.split(":")(schedule.startTime), Number)
			const days = new Set<number>(Arr.map(schedule.days, (day) => WEEKDAY_NUMBER[day]))
			// Start a day before the earliest start that could still be running at `fromMs`.
			const first = DateTime.toParts(
				DateTime.makeZonedUnsafe(Num.subtract(Num.subtract(fromMs, durationMs), DAY_MS), {
					timeZone,
				}),
			)
			const anchorMs = Date.UTC(first.year, Num.decrement(first.month), first.day)
			const dayCount = Num.sum(Math.ceil(Num.divideUnsafe(Num.subtract(toMs, anchorMs), DAY_MS)), 2)
			return Arr.flatMap(Arr.range(0, dayCount), (offset) => {
				// A UTC calendar day stands in for the zone's local date of the same number.
				const date = DateTime.toPartsUtc(
					DateTime.makeUnsafe(Num.sum(anchorMs, Num.multiply(offset, DAY_MS))),
				)
				if (!days.has(date.weekDay)) return []
				// "compatible" puts a start in a spring-forward gap at the zone's next valid time.
				const start = DateTime.makeZoned(
					{ year: date.year, month: date.month, day: date.day, hour, minute },
					{ timeZone, adjustForTimeZone: true, disambiguation: "compatible" },
				)
				return Option.match(start, {
					onNone: () => [],
					onSome: (zoned) => {
						const startsAtMs = DateTime.toEpochMillis(zoned)
						const endsAtMs = Num.sum(startsAtMs, durationMs)
						return startsAtMs < toMs && endsAtMs > fromMs ? [{ startsAtMs, endsAtMs }] : []
					},
				})
			})
		},
	})

/**
 * Occurrences of `schedule` that overlap [fromMs, toMs), including one that began
 * before `fromMs` and is still running, in start order.
 */
export const maintenanceOccurrences = (
	schedule: StoredAlertMaintenanceSchedule,
	fromMs: number,
	toMs: number,
): ReadonlyArray<MaintenanceOccurrence> => {
	if (toMs <= fromMs) return []
	if (schedule._tag === "weekly") return weeklyOccurrences(schedule, fromMs, toMs)
	return schedule.startsAt < toMs && schedule.endsAt > fromMs
		? [{ startsAtMs: schedule.startsAt, endsAtMs: schedule.endsAt }]
		: []
}

/**
 * Whether a window's matchers cover a (service, environment) series for baseline
 * exclusion. Only services and environments count, and at least one must be named,
 * so a window scoped by rule or tag alone never touches a baseline.
 */
export const maintenanceWindowCoversSeries = (
	matchers: AlertSilenceMatchers,
	serviceName: string,
	environment: string,
): boolean => {
	const services = matchers.services ?? []
	const environments = matchers.environments ?? []
	if (services.length === 0 && environments.length === 0) return false
	return (
		(services.length === 0 || services.includes(serviceName)) &&
		(environments.length === 0 || environments.includes(environment))
	)
}

/** The reason a window's occurrence silences with; kept within a silence reason's limit. */
export const maintenanceSilenceReason = (name: string, reason: string | null): string =>
	Str.slice(0, 500)(reason === null ? `Maintenance: ${name}` : `Maintenance: ${name} (${reason})`)

export const AlertMaintenanceWindowName = Schema.String.check(
	Schema.isMinLength(1),
	Schema.isTrimmed(),
	Schema.isMaxLength(MAX_MAINTENANCE_WINDOW_NAME_LENGTH),
)

export const AlertMaintenanceWindowReason = Schema.String.check(
	Schema.isMinLength(1),
	Schema.isTrimmed(),
	Schema.isMaxLength(MAX_MAINTENANCE_WINDOW_REASON_LENGTH),
)

export const AlertMaintenanceOccurrence = Schema.Struct({
	startsAt: IsoDateTimeString,
	endsAt: IsoDateTimeString,
})

export class AlertMaintenanceWindowDocument extends Schema.Class<AlertMaintenanceWindowDocument>(
	"AlertMaintenanceWindowDocument",
)({
	id: AlertMaintenanceWindowId,
	name: Schema.String,
	reason: Schema.NullOr(Schema.String),
	matchers: AlertSilenceMatchers,
	schedule: AlertMaintenanceSchedule,
	excludeFromBaselines: Schema.Boolean,
	enabled: Schema.Boolean,
	/** The occurrence running now, else the next one; null when none is left or the window is disabled. */
	nextOccurrence: Schema.NullOr(AlertMaintenanceOccurrence),
	createdBy: UserId,
	updatedBy: UserId,
	createdAt: IsoDateTimeString,
	updatedAt: IsoDateTimeString,
}) {}

export class AlertMaintenanceWindowsListResponse extends Schema.Class<AlertMaintenanceWindowsListResponse>(
	"AlertMaintenanceWindowsListResponse",
)({
	windows: Schema.Array(AlertMaintenanceWindowDocument),
}) {}

export class AlertMaintenanceWindowCreateRequest extends Schema.Class<AlertMaintenanceWindowCreateRequest>(
	"AlertMaintenanceWindowCreateRequest",
)({
	name: AlertMaintenanceWindowName,
	reason: Schema.optionalKey(Schema.NullOr(AlertMaintenanceWindowReason)),
	matchers: AlertSilenceMatchers,
	schedule: AlertMaintenanceSchedule,
	excludeFromBaselines: Schema.optionalKey(Schema.Boolean),
	enabled: Schema.optionalKey(Schema.Boolean),
}) {}

export class AlertMaintenanceWindowUpdateRequest extends Schema.Class<AlertMaintenanceWindowUpdateRequest>(
	"AlertMaintenanceWindowUpdateRequest",
)({
	name: Schema.optionalKey(AlertMaintenanceWindowName),
	reason: Schema.optionalKey(Schema.NullOr(AlertMaintenanceWindowReason)),
	matchers: Schema.optionalKey(AlertSilenceMatchers),
	schedule: Schema.optionalKey(AlertMaintenanceSchedule),
	excludeFromBaselines: Schema.optionalKey(Schema.Boolean),
	enabled: Schema.optionalKey(Schema.Boolean),
}) {}

export class AlertMaintenanceWindowNotFoundError extends HttpTaggedError<AlertMaintenanceWindowNotFoundError>()(
	"@maple/http/errors/AlertMaintenanceWindowNotFoundError",
	{ message: Schema.String, maintenanceWindowId: AlertMaintenanceWindowId },
	{
		status: 404,
		code: "alert_maintenance_window_not_found",
		title: "Maintenance window not found",
		message: "No such maintenance window.",
		param: "id",
		retry: "never",
		recovery: "none",
		exposure: "redacted",
	},
) {}
