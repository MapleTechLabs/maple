/** The schedule page's rules: the override form, the header's staleness and the calendar feed. */
import { MAX_ONCALL_OVERRIDE_MS, UserId } from "@maple/domain/http"
import type { V2OnCallOverrideCreateParams, V2OnCallSchedule } from "@maple/domain/http/v2"
import { toEpochMs } from "@maple/ui/lib/time-format"
import { Number as Num, Option, Schema } from "effect"
import { localInputMs } from "../model/shared/schedule-draft"
import { msIso } from "../../../kit/alert-time"
import type { LocalCalendarFeed, OverrideDraft } from "./def"

const decodeUserId = Schema.decodeUnknownOption(UserId)

const startOf = (draft: OverrideDraft, timeZone: string) =>
	draft.startMs === null ? localInputMs(draft.startsAt, timeZone) : Option.some(draft.startMs)

const endOf = (draft: OverrideDraft, timeZone: string) =>
	draft.endMs === null ? localInputMs(draft.endsAt, timeZone) : Option.some(draft.endMs)

/** What keeps the override from being created, in the words the dialog shows. */
export const overrideIssue = (
	draft: OverrideDraft,
	timeZone: string,
	nowMs: number,
): Option.Option<string> => {
	const start = startOf(draft, timeZone)
	const end = endOf(draft, timeZone)
	if (Option.isNone(decodeUserId(draft.userId))) return Option.some("Pick who covers the shift")
	if (Option.isNone(start) || Option.isNone(end))
		return Option.some("Pick when the override starts and ends")
	if (end.value <= start.value) return Option.some("End the override after it starts")
	if (end.value <= nowMs) return Option.some("End the override in the future")
	if (Num.subtract(end.value, start.value) > MAX_ONCALL_OVERRIDE_MS)
		return Option.some("Keep an override to 90 days")
	return Option.none()
}

/** The create request, once the draft has no issue: times in UTC. */
export const overridePayload = (
	draft: OverrideDraft,
	timeZone: string,
	nowMs: number,
): Option.Option<V2OnCallOverrideCreateParams> =>
	Option.isSome(overrideIssue(draft, timeZone, nowMs))
		? Option.none()
		: Option.flatMap(decodeUserId(draft.userId), (user_id) =>
				Option.map(
					Option.all([startOf(draft, timeZone), endOf(draft, timeZone)]),
					([start, end]) => ({
						user_id,
						starts_at: msIso(start),
						ends_at: msIso(end),
					}),
				),
			)

/** With nobody on call there is no handoff to wait for, so the header is read again every 5 minutes. */
export const SCHEDULE_MAX_AGE_MS = Num.multiply(5, 60_000)

export type HeaderClock = Readonly<{ scheduleReadAtMs: number | null; scheduleAskedAtMs: number | null }>

/** A re-read asked since the last answer (failing, or in flight) waits the max age, not every tick. */
const isRetryWaiting = (clock: HeaderClock, nowMs: number): boolean => {
	const askedAt = clock.scheduleAskedAtMs
	const readAt = clock.scheduleReadAtMs
	return (
		askedAt !== null &&
		readAt !== null &&
		askedAt > readAt &&
		Num.subtract(nowMs, askedAt) < SCHEDULE_MAX_AGE_MS
	)
}

/** The header's shift has handed off, or a gap has gone unchecked too long. */
export const isScheduleStale = (
	clock: HeaderClock,
	schedule: V2OnCallSchedule | null,
	nowMs: number,
): boolean =>
	schedule !== null &&
	!isRetryWaiting(clock, nowMs) &&
	Option.match(Option.fromNullishOr(schedule.on_call_now), {
		onSome: (now) => toEpochMs(now.ends_at) <= nowMs,
		onNone: () => Num.subtract(nowMs, clock.scheduleReadAtMs ?? nowMs) >= SCHEDULE_MAX_AGE_MS,
	})

/**
 * What this page did to the feed, against a later read of the schedule. A link someone else made
 * since (a time that is neither ours nor the one we ended) wins: ours is dead, or our "off" is no
 * longer true. A read that still shows the link we ended left before our change landed. So did one
 * that says off, until a read has shown our link: after that, off means someone turned it off.
 */
export const reconcileCalendarFeed = (
	local: LocalCalendarFeed | null,
	schedule: V2OnCallSchedule,
): LocalCalendarFeed | null => {
	if (local === null) return null
	const read = schedule.calendar_feed_created_at
	if (read === local.createdAt) return read === null ? local : { ...local, isConfirmed: true }
	if (read === null) return local.isConfirmed ? null : local
	return read === local.ended ? local : null
}

/** When the feed's current link was made, as this page knows it: its own change over the read. */
export const calendarFeedSince = (
	local: LocalCalendarFeed | null,
	schedule: V2OnCallSchedule | null,
): string | null => (local !== null ? local.createdAt : (schedule?.calendar_feed_created_at ?? null))
