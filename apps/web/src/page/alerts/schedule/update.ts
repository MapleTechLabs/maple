import { MAX_ONCALL_OVERRIDE_MS, UserId } from "@maple/domain/http"
import type { V2OnCallOverrideCreateParams, V2OnCallSchedule } from "@maple/domain/http/v2"
import { Option, Result, Schema } from "effect"
import { AsyncData, Command as FoldkitCommand } from "foldkit"
import * as Keyed from "@maple/views/data/keyed"
import { requestKey } from "@maple/views/data/request-key"
import * as CopyButton from "@maple/views/ui/copy-button"
import * as Dialog from "@maple/views/ui/dialog"
import { zonedDayStart } from "@maple/views/ui/shift-timeline"
import type { AppRoute } from "../../../route"
import { type PageContext, PageOutMessage, type PageReturn } from "../../contract"
import { DEFAULT_RANGE_DAYS, FocusGap } from "../shared/coverage-preview"
import { CALENDAR_FEED_EXISTS_CODE, scheduleIdFromUrl } from "../shared/oncall-schedules"
import { localInputMs, localInputOf } from "../shared/schedule-draft"
import {
	CreateCalendarFeed,
	CreateOverride,
	DeleteCalendarFeed,
	DeleteOverride,
	FetchOverrides,
	FetchSchedule,
	FetchScheduleMembers,
	FetchScheduleSession,
	FetchShifts,
	ReadScheduleClock,
} from "./command"
import { Message } from "./message"
import { type Model, type OverrideDraft } from "./model"
import { msIso } from "../../kit/alert-time"
import { acceptGrants } from "../../kit/session-grants"
import { canManageOnCall } from "../../kit/session-grants"
import { toEpochMs } from "@maple/ui/lib/time-format"

type Return = PageReturn<Model, Message>
type ScheduleRoute = Extract<AppRoute, { readonly _tag: "AlertsSchedule" }>

export const OVERRIDE_DIALOG_ID = "schedule-override"
export const DELETE_OVERRIDE_DIALOG_ID = "schedule-delete-override"
export const CALENDAR_FEED_DIALOG_ID = "schedule-calendar-feed"

/** The calendar steps a week of the schedule zone's days at a time. */
export const CALENDAR_DAYS = 7

/** Prefixes the calendar's gap bar ids. */
export const CALENDAR_SCOPE = "schedule-calendar"

export const scheduleOf = (model: Model): Option.Option<V2OnCallSchedule> =>
	AsyncData.getData(model.schedule.data)

/** The calendar's range: whole days on the schedule's own clock. */
export const rangeOf = (model: Model): Option.Option<Readonly<{ fromMs: number; toMs: number }>> =>
	Option.flatMap(scheduleOf(model), (schedule) =>
		model.nowMs === null
			? Option.none()
			: Option.some({
					fromMs: zonedDayStart(model.nowMs, schedule.time_zone, model.weekOffset * CALENDAR_DAYS),
					toMs: zonedDayStart(
						model.nowMs,
						schedule.time_zone,
						model.weekOffset * CALENDAR_DAYS + Number(model.rangeDays),
					),
				}),
	)

/**
 * The shifts are read this far past either edge: the API clips shifts to the range it is asked,
 * so a shift crossing the week's edge keeps its real bounds (a custom layer's longest is 14 days).
 */
export const SHIFT_READ_MARGIN_MS = 14 * 86_400_000

/** The range the shifts are read over: the calendar's, widened by the margin. */
export const readRangeOf = (model: Model): Option.Option<Readonly<{ fromMs: number; toMs: number }>> =>
	Option.map(rangeOf(model), ({ fromMs, toMs }) => ({
		fromMs: fromMs - SHIFT_READ_MARGIN_MS,
		toMs: toMs + SHIFT_READ_MARGIN_MS,
	}))

export const init = (route: ScheduleRoute, context: PageContext): Return => {
	const scheduleId = Option.getOrNull(scheduleIdFromUrl(route.scheduleId))
	const model: Model = {
		rawScheduleId: route.scheduleId,
		scheduleId,
		nowMs: null,
		schedule: Keyed.idle(),
		scheduleAskedAtMs: null,
		weekOffset: 0,
		rangeDays: DEFAULT_RANGE_DAYS,
		shifts: Keyed.idle(),
		overrides: Keyed.idle(),
		members: null,
		isMembersFailed: false,
		grants: [],
		overrideDialog: Dialog.init(OVERRIDE_DIALOG_ID, "dialog"),
		overrideDraft: { userId: "", startsAt: "", endsAt: "", startMs: null, endMs: null },
		isShowingOverrideErrors: false,
		isCreatingOverride: false,
		overrideError: null,
		overrideOpenCount: 0,
		deletingOverrideId: null,
		confirmDeleteOverrideId: null,
		deleteOverrideDialog: Dialog.init(DELETE_OVERRIDE_DIALOG_ID, "alert-dialog"),
		calendarFeed: null,
		calendarFeedChange: null,
		calendarCopy: CopyButton.init(),
		isChangingCalendarFeed: false,
		calendarFeedAction: null,
		calendarFeedDialog: Dialog.init(CALENDAR_FEED_DIALOG_ID, "alert-dialog"),
	}
	const common = [
		ReadScheduleClock(),
		FetchScheduleMembers(),
		FetchScheduleSession({ orgId: context.orgId }),
	]
	if (scheduleId === null) return { model, commands: common }
	const schedule = Keyed.supersede(
		model.schedule,
		requestKey(context.orgId, "oncallSchedules.retrieve", { id: scheduleId }),
	)
	const overrides = Keyed.supersede(
		model.overrides,
		requestKey(context.orgId, "oncallSchedules.listOverrides", { id: scheduleId }),
	)
	return {
		model: { ...model, schedule, overrides },
		commands: [
			...common,
			FetchSchedule({ key: schedule.key, scheduleId }),
			FetchOverrides({ key: overrides.key, scheduleId }),
		],
	}
}

/**
 * The shifts of the range on screen; a new range or a write reads them again. A tick's `Load`
 * leaves a failure on screen: only Try again asks again.
 */
const requestShifts = (model: Model, context: PageContext, mode: Keyed.ReadMode): Return => {
	const scheduleId = model.scheduleId
	return Option.match(readRangeOf(model), {
		onNone: () => ({ model }),
		onSome: ({ fromMs, toMs }) => {
			if (scheduleId === null) return { model }
			const key = requestKey(context.orgId, "oncallSchedules.shifts", { id: scheduleId, fromMs, toMs })
			const requested =
				mode === "Supersede"
					? Keyed.requestFor(model.shifts, key, mode)
					: Keyed.requestKeepingFailure(model.shifts, key, mode)
			return Option.match(requested, {
				onNone: () => ({ model }),
				onSome: (shifts) => ({
					model: { ...model, shifts },
					commands: [FetchShifts({ key: shifts.key, scheduleId, fromMs, toMs })],
				}),
			})
		},
	})
}

/** The schedule read again: its header's "on call now" moves with a handoff or an override. */
const refreshSchedule = (model: Model, context: PageContext): Return => {
	const scheduleId = model.scheduleId
	if (scheduleId === null) return { model }
	const schedule = Keyed.supersede(
		model.schedule,
		requestKey(context.orgId, "oncallSchedules.retrieve", { id: scheduleId }),
	)
	return { model: { ...model, schedule }, commands: [FetchSchedule({ key: schedule.key, scheduleId })] }
}

/** An override write: the overrides, the shifts and the schedule's "on call now" are read again. */
const refreshOverrides = (model: Model, context: PageContext): Return => {
	const scheduleId = model.scheduleId
	if (scheduleId === null) return { model }
	const key = requestKey(context.orgId, "oncallSchedules.listOverrides", { id: scheduleId })
	const overrides = Keyed.supersede(model.overrides, key)
	const shifts = requestShifts({ ...model, overrides }, context, "Supersede")
	const schedule = refreshSchedule(shifts.model, context)
	return {
		model: schedule.model,
		commands: [
			FetchOverrides({ key: overrides.key, scheduleId }),
			...(shifts.commands ?? []),
			...(schedule.commands ?? []),
		],
	}
}

/** With nobody on call there is no handoff to wait for, so the header is read again every 5 minutes. */
const SCHEDULE_MAX_AGE_MS = 5 * 60_000

/** The header's shift has handed off, or a gap has gone unchecked too long. */
export const isScheduleStale = (model: Model, nowMs: number): boolean =>
	// A failed re-read keeps the last schedule (`Stale`), which still ages and hands off.
	Option.isSome(AsyncData.getData(model.schedule.data)) &&
	!isScheduleRetryWaiting(model, nowMs) &&
	Option.exists(scheduleOf(model), (schedule) =>
		Option.match(Option.fromNullishOr(schedule.on_call_now), {
			onSome: (now) => toEpochMs(now.ends_at) <= nowMs,
			onNone: () => nowMs - (model.schedule.updatedAtMs ?? nowMs) >= SCHEDULE_MAX_AGE_MS,
		}),
	)

/** A re-read asked since the last answer (failing, or in flight) waits the max age, not every tick. */
const isScheduleRetryWaiting = (model: Model, nowMs: number): boolean => {
	const askedAt = model.scheduleAskedAtMs
	const readAt = model.schedule.updatedAtMs
	return (
		askedAt !== null && readAt !== undefined && askedAt > readAt && nowMs - askedAt < SCHEDULE_MAX_AGE_MS
	)
}

const clockRead = (model: Model, context: PageContext, nowMs: number): Return => {
	const shifts = requestShifts({ ...model, nowMs }, context, "Load")
	if (!isScheduleStale(shifts.model, nowMs)) return shifts
	const schedule = refreshSchedule({ ...shifts.model, scheduleAskedAtMs: nowMs }, context)
	return { model: schedule.model, commands: [...(shifts.commands ?? []), ...(schedule.commands ?? [])] }
}

const decodeUserId = Schema.decodeUnknownOption(UserId)

export const overrideIssue = (
	draft: OverrideDraft,
	timeZone: string,
	nowMs: number,
): Option.Option<string> => {
	const start = draft.startMs === null ? localInputMs(draft.startsAt, timeZone) : Option.some(draft.startMs)
	const end = draft.endMs === null ? localInputMs(draft.endsAt, timeZone) : Option.some(draft.endMs)
	if (Option.isNone(decodeUserId(draft.userId))) return Option.some("Pick who covers the shift")
	if (Option.isNone(start) || Option.isNone(end))
		return Option.some("Pick when the override starts and ends")
	if (end.value <= start.value) return Option.some("End the override after it starts")
	if (end.value <= nowMs) return Option.some("End the override in the future")
	if (end.value - start.value > MAX_ONCALL_OVERRIDE_MS) return Option.some("Keep an override to 90 days")
	return Option.none()
}

const payloadOf = (
	draft: OverrideDraft,
	timeZone: string,
	nowMs: number,
): Option.Option<V2OnCallOverrideCreateParams> =>
	Option.isSome(overrideIssue(draft, timeZone, nowMs))
		? Option.none()
		: Option.flatMap(decodeUserId(draft.userId), (user_id) =>
				Option.flatMap(
					Option.all([
						draft.startMs === null
							? localInputMs(draft.startsAt, timeZone)
							: Option.some(draft.startMs),
						draft.endMs === null
							? localInputMs(draft.endsAt, timeZone)
							: Option.some(draft.endMs),
					]),
					([start, end]) =>
						Option.some({
							user_id,
							starts_at: msIso(start),
							ends_at: msIso(end),
						}),
				),
			)

const liftDialog = (model: Model, step: ReturnType<typeof Dialog.update>): Return => ({
	model: { ...model, overrideDialog: step.model },
	commands: FoldkitCommand.mapMessages(step.commands ?? [], (message) =>
		Message.GotOverrideDialogMessage({ message }),
	),
})

/** Opens the override dialog over a range: a clicked shift's, or the next hour's. */
const openOverride = (model: Model, startMs: number, endMs: number): Return =>
	Option.match(scheduleOf(model), {
		onNone: () => ({ model }),
		onSome: (schedule) => {
			// An override cannot lie wholly in the past: one over a running shift starts now.
			const fromMs = Math.max(startMs, model.nowMs ?? startMs)
			return liftDialog(
				{
					...model,
					overrideDraft: {
						userId: "",
						startsAt: localInputOf(fromMs, schedule.time_zone),
						endsAt: localInputOf(endMs, schedule.time_zone),
						startMs: fromMs,
						endMs,
					},
					isShowingOverrideErrors: false,
					overrideError: null,
					overrideOpenCount: model.overrideOpenCount + 1,
				},
				Dialog.open(model.overrideDialog),
			)
		},
	})

const HOUR_MS = 3_600_000

const createOverride = (model: Model): Return => {
	const scheduleId = model.scheduleId
	return Option.match(scheduleOf(model), {
		onNone: () => ({ model }),
		onSome: (schedule) =>
			model.isCreatingOverride || scheduleId === null
				? { model }
				: Option.match(payloadOf(model.overrideDraft, schedule.time_zone, model.nowMs ?? 0), {
						onNone: () => ({ model: { ...model, isShowingOverrideErrors: true } }),
						onSome: (payload) => ({
							model: { ...model, isCreatingOverride: true, overrideError: null },
							commands: [
								CreateOverride({ openCount: model.overrideOpenCount, scheduleId, payload }),
							],
						}),
					}),
	})
}

const updateDeleteDialog = (model: Model, step: ReturnType<typeof Dialog.update>): Return => ({
	model: {
		...model,
		deleteOverrideDialog: step.model,
		confirmDeleteOverrideId: step.outMessage?._tag === "Closed" ? null : model.confirmDeleteOverrideId,
	},
	commands: FoldkitCommand.mapMessages(step.commands ?? [], (message) =>
		Message.GotDeleteOverrideDialogMessage({ message }),
	),
})

/**
 * What this page did to the feed, against a later read of the schedule. A link someone else made
 * since (a time that is neither ours nor the one we ended) wins: ours is dead, or our "off" is no
 * longer true. A read that still shows the link we ended left before our change landed. So did one
 * that says off, until a read has shown our link: after that, off means someone turned it off.
 */
const reconcileCalendarFeed = (
	local: Model["calendarFeed"],
	schedule: V2OnCallSchedule,
): Model["calendarFeed"] => {
	if (local === null) return null
	const read = schedule.calendar_feed_created_at
	if (read === local.createdAt) return read === null ? local : { ...local, isConfirmed: true }
	if (read === null) return local.isConfirmed ? null : local
	return read === local.ended ? local : null
}

/** When the feed's current link was made, as this page knows it: its own change over the read. */
const calendarFeedSince = (model: Model): string | null =>
	model.calendarFeed !== null
		? model.calendarFeed.createdAt
		: Option.match(scheduleOf(model), {
				onNone: () => null,
				onSome: (schedule) => schedule.calendar_feed_created_at,
			})

const updateCalendarDialog = (model: Model, step: ReturnType<typeof Dialog.update>): Return => ({
	model: {
		...model,
		calendarFeedDialog: step.model,
		calendarFeedAction: step.outMessage?._tag === "Closed" ? null : model.calendarFeedAction,
	},
	commands: FoldkitCommand.mapMessages(step.commands ?? [], (message) =>
		Message.GotCalendarFeedDialogMessage({ message }),
	),
})

/**
 * Sends the change the feed section or its dialog asked for, once. A plain create never replaces:
 * the server refuses it when someone else made a link since this page read the schedule.
 */
const changeCalendarFeed = (model: Model, action: "create" | "replace" | "off"): Return =>
	model.isChangingCalendarFeed || model.scheduleId === null
		? { model }
		: {
				model: { ...model, isChangingCalendarFeed: true, calendarFeedChange: action },
				commands: [
					action === "off"
						? DeleteCalendarFeed({ scheduleId: model.scheduleId })
						: CreateCalendarFeed({
								scheduleId: model.scheduleId,
								replace: action === "replace",
							}),
				],
			}

const toast = (type: "success" | "error", title: string, description = "") =>
	PageOutMessage.RequestedToast({ type, title, description })

const moveWeek = (model: Model, context: PageContext, weekOffset: number): Return =>
	requestShifts({ ...model, weekOffset }, context, "Load")

export const update = (model: Model, message: Message, context: PageContext): Return =>
	Message.match<Return>(message, {
		ReadClock: ({ nowMs }) => clockRead(model, context, nowMs),
		CompletedFetchSchedule: ({ key, readAtMs, result }) =>
			requestShifts(
				{
					...model,
					schedule: Keyed.accept(model.schedule, key, result, readAtMs),
					// Only a read this page is waiting for says anything about the feed.
					calendarFeed:
						model.schedule.key !== key
							? model.calendarFeed
							: Result.match(result, {
									onFailure: () => model.calendarFeed,
									onSuccess: (schedule) =>
										reconcileCalendarFeed(model.calendarFeed, schedule),
								}),
				},
				context,
				"Load",
			),
		ClickedRetryShifts: () => requestShifts(model, context, "Supersede"),
		ClickedRetryOverrides: () => refreshOverrides(model, context),
		CompletedFetchShifts: ({ key, result }) => ({
			model: { ...model, shifts: Keyed.accept(model.shifts, key, result) },
		}),
		CompletedFetchOverrides: ({ key, result }) => ({
			model: { ...model, overrides: Keyed.accept(model.overrides, key, result) },
		}),
		CompletedFetchMembers: ({ result }) =>
			Result.match(result, {
				onSuccess: (members) => ({ model: { ...model, members, isMembersFailed: false } }),
				// A failed read keeps names neutral ("Member") rather than calling everyone a former member.
				onFailure: () => ({ model: { ...model, isMembersFailed: true } }),
			}),
		CompletedFetchSession: (answer) => ({ model: acceptGrants(model, context.orgId, answer) }),
		ClickedRetry: () => refreshSchedule(model, context),
		ClickedPreviousWeek: () => moveWeek(model, context, model.weekOffset - 1),
		ClickedNextWeek: () => moveWeek(model, context, model.weekOffset + 1),
		ClickedThisWeek: () => moveWeek(model, context, 0),
		PickedRange: ({ days }) => requestShifts({ ...model, rangeDays: days }, context, "Load"),
		ClickedGap: ({ index }) => ({
			model,
			commands: [
				FoldkitCommand.mapMessage(FocusGap({ scope: CALENDAR_SCOPE, index }), () =>
					Message.CompletedFocusGap(),
				),
			],
		}),
		CompletedFocusGap: () => ({ model }),
		// An ended shift has nothing left to cover; a running one is covered from now to its end.
		ClickedShift: ({ startMs, endMs }) =>
			canManageOnCall(model) && endMs > (model.nowMs ?? 0)
				? openOverride(model, startMs, endMs)
				: { model },
		ClickedNewOverride: () => {
			const now = model.nowMs ?? 0
			const start = Math.ceil(now / HOUR_MS) * HOUR_MS
			return openOverride(model, start, start + 8 * HOUR_MS)
		},
		GotOverrideDialogMessage: ({ message: child }) =>
			model.isCreatingOverride && Dialog.isDismissal(child)
				? { model }
				: liftDialog(model, Dialog.update(model.overrideDialog, child)),
		ChangedOverrideUser: ({ value }) => ({
			model: { ...model, overrideDraft: { ...model.overrideDraft, userId: value } },
		}),
		ChangedOverrideStart: ({ value }) => ({
			model: { ...model, overrideDraft: { ...model.overrideDraft, startsAt: value, startMs: null } },
		}),
		ChangedOverrideEnd: ({ value }) => ({
			model: { ...model, overrideDraft: { ...model.overrideDraft, endsAt: value, endMs: null } },
		}),
		ClickedCreateOverride: () => createOverride(model),
		CompletedCreateOverride: ({ openCount, result }) =>
			openCount !== model.overrideOpenCount
				? { model }
				: Result.match(result, {
						onSuccess: (): Return => {
							const closed = liftDialog(
								{ ...model, isCreatingOverride: false },
								Dialog.close(model.overrideDialog),
							)
							const refreshed = refreshOverrides(closed.model, context)
							return {
								model: refreshed.model,
								commands: [...(closed.commands ?? []), ...(refreshed.commands ?? [])],
								outMessage: toast("success", "Override created"),
							}
						},
						onFailure: (failure): Return => ({
							model: { ...model, isCreatingOverride: false, overrideError: failure.message },
						}),
					}),
		ClickedDeleteOverride: ({ overrideId }) =>
			model.deletingOverrideId !== null || !canManageOnCall(model)
				? { model }
				: updateDeleteDialog(
						{ ...model, confirmDeleteOverrideId: overrideId },
						Dialog.open(model.deleteOverrideDialog),
					),
		ClickedConfirmDeleteOverride: () => {
			const overrideId = model.confirmDeleteOverrideId
			return overrideId === null || model.deletingOverrideId !== null || model.scheduleId === null
				? { model }
				: {
						model: { ...model, deletingOverrideId: overrideId },
						commands: [DeleteOverride({ scheduleId: model.scheduleId, overrideId })],
					}
		},
		GotDeleteOverrideDialogMessage: ({ message: child }) =>
			// The dialog ignores dismissal while the delete is in flight.
			model.deletingOverrideId !== null && Dialog.isDismissal(child)
				? { model }
				: updateDeleteDialog(model, Dialog.update(model.deleteOverrideDialog, child)),
		ClickedCreateCalendarFeed: () => changeCalendarFeed(model, "create"),
		ClickedReplaceCalendarFeed: () =>
			updateCalendarDialog(
				{ ...model, calendarFeedAction: "replace" },
				Dialog.open(model.calendarFeedDialog),
			),
		ClickedTurnOffCalendarFeed: () =>
			updateCalendarDialog(
				{ ...model, calendarFeedAction: "off" },
				Dialog.open(model.calendarFeedDialog),
			),
		// Escape and Cancel are ignored while the change runs.
		GotCalendarFeedDialogMessage: ({ message: child }) =>
			model.isChangingCalendarFeed && Dialog.isDismissal(child)
				? { model }
				: updateCalendarDialog(model, Dialog.update(model.calendarFeedDialog, child)),
		ClickedConfirmCalendarFeed: () =>
			model.calendarFeedAction === null
				? { model }
				: changeCalendarFeed(model, model.calendarFeedAction),
		CompletedCreateCalendarFeed: ({ result }) => {
			const settled = { ...model, isChangingCalendarFeed: false, calendarFeedChange: null }
			return Result.match(result, {
				onSuccess: (feed): Return => {
					const closed = updateCalendarDialog(
						{
							...settled,
							calendarFeed: {
								url: feed.url,
								createdAt: feed.created_at,
								ended: calendarFeedSince(model),
								isConfirmed: false,
							},
							calendarCopy: CopyButton.init(),
						},
						Dialog.close(settled.calendarFeedDialog),
					)
					return { ...closed, outMessage: toast("success", "Calendar link created") }
				},
				onFailure: (failure): Return => {
					if (failure.code !== CALENDAR_FEED_EXISTS_CODE) {
						return {
							model: settled,
							outMessage: toast("error", "Couldn't create the calendar link", failure.message),
						}
					}
					// Someone else made a link since this page read the schedule: show theirs, and
					// leave replacing it (which ends it) to a deliberate click.
					const refreshed = refreshSchedule({ ...settled, calendarFeed: null }, context)
					return {
						...refreshed,
						outMessage: toast(
							"error",
							"This schedule already has a calendar link",
							"Someone made one since you opened this page. Replace it only if you need a new link: that ends theirs.",
						),
					}
				},
			})
		},
		CompletedDeleteCalendarFeed: ({ result }) => {
			const settled = { ...model, isChangingCalendarFeed: false, calendarFeedChange: null }
			return Result.match(result, {
				onSuccess: (): Return => {
					const closed = updateCalendarDialog(
						{
							...settled,
							calendarFeed: {
								url: null,
								createdAt: null,
								ended: calendarFeedSince(model),
								isConfirmed: false,
							},
						},
						Dialog.close(settled.calendarFeedDialog),
					)
					return { ...closed, outMessage: toast("success", "Calendar link turned off") }
				},
				onFailure: (failure): Return => ({
					model: settled,
					outMessage: toast("error", "Couldn't turn off the calendar link", failure.message),
				}),
			})
		},
		GotCalendarCopyMessage: ({ message: child }) => {
			const step = CopyButton.update(model.calendarCopy, child)
			return {
				model: { ...model, calendarCopy: step.model },
				commands: FoldkitCommand.mapMessages(step.commands ?? [], (inner) =>
					Message.GotCalendarCopyMessage({ message: inner }),
				),
			}
		},
		CompletedDeleteOverride: ({ result }) => {
			const settled = { ...model, deletingOverrideId: null }
			const closed = updateDeleteDialog(settled, Dialog.close(settled.deleteOverrideDialog))
			// Either way the list is read again: a 404 means someone else already removed it.
			const refreshed = refreshOverrides(closed.model, context)
			return {
				model: refreshed.model,
				commands: [...(closed.commands ?? []), ...(refreshed.commands ?? [])],
				outMessage: Result.match(result, {
					onSuccess: () => toast("success", "Override deleted"),
					onFailure: (failure) => toast("error", "Couldn't delete the override", failure.message),
				}),
			}
		},
	})

export const overridesOf = (model: Model) =>
	Option.getOrElse(AsyncData.getData(model.overrides.data), () => [])
