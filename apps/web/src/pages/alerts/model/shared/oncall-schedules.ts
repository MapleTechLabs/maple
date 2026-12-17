import { MAX_ONCALL_FUTURE_OVERRIDES, type OnCallOverrideId, type OnCallScheduleId } from "@maple/domain/http"
import {
	OnCallSchedulePublicId,
	type V2OnCallOverride,
	type V2OnCallOverrideCreateParams,
	type V2OnCallSchedule,
	type V2OnCallScheduleCreateParams,
} from "@maple/domain/http/v2"
import { Number as Num, Effect, Option, Schema } from "effect"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { MapleApiV2Client } from "../../../../platform/api-clients"
import { AppRoute, hrefOf } from "../../../../route/index"
import type { AlertsScheduleNewSearch } from "../../../../route/search"
import { msIso } from "../../../../kit/alert-time"
import { formatSpan } from "../../../../kit/alert-time"
import { toEpochMs } from "@maple/ui/lib/time-format"

/** An org holds at most 50 schedules, one v2 page. */
export const SCHEDULE_LIST_LIMIT = 50

/** 409 on delete while an escalation chain still pages the schedule. */
export const SCHEDULE_IN_USE_CODE = "oncall_schedule_in_use"

/**
 * Fired on `window` after a schedule or override is written, so the sidebar's on-call pill reads
 * again (a page's single out-message is already its toast or navigation).
 */
export const ONCALL_CHANGED_EVENT = "maple:oncall-schedules-changed"

const announceOnCallChange = Effect.sync(() => window.dispatchEvent(new Event(ONCALL_CHANGED_EVENT)))

export const listOnCallSchedules = Effect.gen(function* () {
	const client = yield* MapleApiV2Client
	const page = yield* client.oncallSchedules.list({ query: { limit: SCHEDULE_LIST_LIMIT } })
	return page.data
}).pipe(Effect.mapError(toLoadFailure))

export const retrieveOnCallSchedule = (id: OnCallScheduleId) =>
	Effect.gen(function* () {
		const client = yield* MapleApiV2Client
		return yield* client.oncallSchedules.retrieve({ params: { id } })
	}).pipe(Effect.mapError(toLoadFailure))

/** Creates a schedule, or replaces `editingId`'s fields (overrides are kept). */
export const saveOnCallSchedule = (
	editingId: OnCallScheduleId | null,
	payload: V2OnCallScheduleCreateParams,
) =>
	Effect.gen(function* () {
		const client = yield* MapleApiV2Client
		return editingId === null
			? yield* client.oncallSchedules.create({ payload })
			: yield* client.oncallSchedules.update({
					params: { id: editingId },
					payload: { ...payload, description: payload.description ?? null },
				})
	}).pipe(
		Effect.mapError(toLoadFailure),
		Effect.tap(() => announceOnCallChange),
	)

export const deleteOnCallSchedule = (id: OnCallScheduleId) =>
	Effect.gen(function* () {
		const client = yield* MapleApiV2Client
		yield* client.oncallSchedules.delete({ params: { id } })
	}).pipe(
		Effect.mapError(toLoadFailure),
		Effect.tap(() => announceOnCallChange),
	)

/** Each layer's shifts and the final ones over `[fromMs, toMs)`. */
export const listShifts = (id: OnCallScheduleId, fromMs: number, toMs: number) =>
	Effect.gen(function* () {
		const client = yield* MapleApiV2Client
		return yield* client.oncallSchedules.shifts({
			params: { id },
			query: { from: msIso(fromMs), to: msIso(toMs) },
		})
	}).pipe(Effect.mapError(toLoadFailure))

const OVERRIDES_PAGE_SIZE = 100

/** The overrides that have not ended yet, by start: every page (a schedule holds up to 500). */
export const listOverrides = (id: OnCallScheduleId) =>
	Effect.gen(function* () {
		const client = yield* MapleApiV2Client
		const pages = (
			cursor: string | undefined,
			read: ReadonlyArray<V2OnCallOverride>,
		): Effect.Effect<ReadonlyArray<V2OnCallOverride>, LoadFailure> =>
			client.oncallSchedules
				.listOverrides({
					params: { id },
					query: {
						limit: OVERRIDES_PAGE_SIZE,
						...Option.match(Option.fromUndefinedOr(cursor), {
							onNone: () => undefined,
							onSome: (cursor) => ({ cursor }),
						}),
					},
				})
				.pipe(
					Effect.mapError(toLoadFailure),
					Effect.flatMap((page) => {
						const all = [...read, ...page.data]
						return page.has_more &&
							page.next_cursor !== null &&
							all.length < MAX_ONCALL_FUTURE_OVERRIDES
							? pages(page.next_cursor, all)
							: Effect.succeed(all)
					}),
				)
		return yield* pages(undefined, [])
	})

/** The code a create answers with when the feed already has a link and `replace` was not asked. */
export const CALENDAR_FEED_EXISTS_CODE = "oncall_calendar_feed_exists"

/**
 * Turns the schedule's calendar feed on, or with `replace` swaps its link; the link comes back
 * only here. Without `replace` a feed that already has a link is left alone and the call fails.
 */
export const createCalendarFeed = (id: OnCallScheduleId, replace: boolean) =>
	Effect.gen(function* () {
		const client = yield* MapleApiV2Client
		return yield* client.oncallSchedules.createCalendarFeed({
			params: { id },
			query: { replace: replace ? "true" : "false" },
		})
	}).pipe(Effect.mapError(toLoadFailure))

export const deleteCalendarFeed = (id: OnCallScheduleId) =>
	Effect.gen(function* () {
		const client = yield* MapleApiV2Client
		yield* client.oncallSchedules.deleteCalendarFeed({ params: { id } })
	}).pipe(Effect.mapError(toLoadFailure))

export const createOverride = (id: OnCallScheduleId, payload: V2OnCallOverrideCreateParams) =>
	Effect.gen(function* () {
		const client = yield* MapleApiV2Client
		return yield* client.oncallSchedules.createOverride({ params: { id }, payload })
	}).pipe(
		Effect.mapError(toLoadFailure),
		Effect.tap(() => announceOnCallChange),
	)

export const deleteOverride = (id: OnCallScheduleId, overrideId: OnCallOverrideId) =>
	Effect.gen(function* () {
		const client = yield* MapleApiV2Client
		yield* client.oncallSchedules.deleteOverride({ params: { id, override_id: overrideId } })
	}).pipe(
		Effect.mapError(toLoadFailure),
		Effect.tap(() => announceOnCallChange),
	)

const encodePublicId = Schema.encodeSync(OnCallSchedulePublicId)

const decodePublicId = Schema.decodeUnknownOption(OnCallSchedulePublicId)

/** The `onc_…` id in a URL as the internal id. */
export const scheduleIdFromUrl = (raw: string): Option.Option<OnCallScheduleId> => decodePublicId(raw)

export const scheduleHref = (id: OnCallScheduleId): string =>
	hrefOf(AppRoute.AlertsSchedule({ scheduleId: encodePublicId(id), search: {} }))

export const newScheduleHref = (search: typeof AlertsScheduleNewSearch.Type = {}): string =>
	hrefOf(AppRoute.AlertsScheduleNew({ search }))

export const editScheduleHref = (id: OnCallScheduleId): string =>
	newScheduleHref({ scheduleId: encodePublicId(id) })

export const oncallTabHref = (): string => hrefOf(AppRoute.AlertsSection({ section: "on-call", search: {} }))

const edgeFormatters = new Map<string, Intl.DateTimeFormat>()

/** "Mon 16 Nov, 09:00" on the wall clock of `timeZone`. */
export const formatShiftEdge = (ms: number, timeZone: string): string => {
	const cached = edgeFormatters.get(timeZone)
	const formatter =
		cached ??
		new Intl.DateTimeFormat("en-GB", {
			timeZone,
			weekday: "short",
			day: "numeric",
			month: "short",
			hour: "2-digit",
			minute: "2-digit",
			hourCycle: "h23",
		})
	if (cached === undefined) edgeFormatters.set(timeZone, formatter)
	return formatter.format(ms)
}

/** "in 45m", "in 5h 10m", "in 3d 4h"; "now" once it has passed. */
export const formatUntil = (nowMs: number, atMs: number): string => {
	const minutes = Num.round(Num.divideUnsafe(Num.subtract(atMs, nowMs), 60_000), 0)
	return minutes <= 0 ? "now" : `in ${formatSpan(Num.multiply(minutes, 60_000))}`
}

/** When the current shift hands off, as epoch ms; none while nobody is on call. */
export const handoffMs = (schedule: V2OnCallSchedule): Option.Option<number> =>
	Option.map(Option.fromNullishOr(schedule.on_call_now), (now) => toEpochMs(now.ends_at))
