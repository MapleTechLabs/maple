// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The schedule page's update: the clock, the calendar, overrides and the calendar feed. */
import type { OnCallScheduleId } from "@maple/domain/http"
import type { V2OnCallSchedule } from "@maple/domain/http/v2"
import { Option } from "effect"
import { CALENDAR_FEED_EXISTS_CODE } from "../../../../page/alerts/shared/oncall-schedules"
import { localInputOf } from "../../../../page/alerts/shared/schedule-draft"
import { ShowToast } from "../../../app-requests"
import { FocusCoverageGap } from "../../../kit/CoveragePreview"
import {
	RefreshAfterOverrideWrite,
	RefreshScheduleHeader,
	RefreshScheduleShifts,
} from "../../../queries/oncall"
import {
	CALENDAR_SCOPE,
	canManageOnCall,
	type ScheduleDef,
	scheduleIdOf,
	type ScheduleModel,
	scheduleValueOf,
} from "./def"
import { calendarFeedSince, isScheduleStale, overridePayload, reconcileCalendarFeed } from "./derive"
import { CreateCalendarFeed, CreateOverride, DeleteCalendarFeed, DeleteOverride } from "./messages"

type Update = Parameters<typeof ScheduleDef.make>[0]["update"]

const HOUR_MS = 3_600_000

const toast = (type: "success" | "error", title: string, description = "") =>
	ShowToast.make({ type, title, description })

type Change = "create" | "replace" | "off"

export const scheduleUpdate: Update = {
	ReadClock: ($, { nowMs }) => {
		const schedule = scheduleValueOf($.queries.schedule)
		// A schedule that landed before the clock was read counts from this first reading.
		const readAt = $.model.scheduleReadAtMs ?? (schedule === null ? null : nowMs)
		const clock = { scheduleReadAtMs: readAt, scheduleAskedAtMs: $.model.scheduleAskedAtMs }
		return isScheduleStale(clock, schedule, nowMs)
			? $.evolve({ nowMs, scheduleReadAtMs: readAt, scheduleAskedAtMs: nowMs }).run(
					RefreshScheduleHeader.make({}),
				)
			: $.evolve({ nowMs, scheduleReadAtMs: readAt })
	},
	// Only a read this page waits for reaches here: the query holds one schedule's answers.
	ReadSchedule: ($, { schedule }) =>
		$.evolve({
			scheduleReadAtMs: $.model.nowMs,
			calendarFeed: reconcileCalendarFeed($.model.calendarFeed, schedule),
		}),
	ClickedRetry: ($) => $.run(RefreshScheduleHeader.make({})),
	ClickedRetryShifts: ($) => $.run(RefreshScheduleShifts.make({})),
	ClickedRetryOverrides: ($) => $.run(RefreshAfterOverrideWrite.make({})),
	ClickedPreviousWeek: ($) => $.evolve({ weekOffset: $.model.weekOffset - 1 }),
	ClickedNextWeek: ($) => $.evolve({ weekOffset: $.model.weekOffset + 1 }),
	ClickedThisWeek: ($) => $.evolve({ weekOffset: 0 }),
	PickedRange: ($, { days }) => $.evolve({ rangeDays: days }),
	ClickedGap: ($, { index }) => $.run(FocusCoverageGap.make({ scope: CALENDAR_SCOPE, index })),
	// An ended shift has nothing left to cover; a running one is covered from now to its end.
	ClickedShift: ($, { startMs, endMs }) => {
		const schedule = scheduleValueOf($.queries.schedule)
		return schedule !== null && canManageOnCall($.props, $.queries.grants) && endMs > ($.model.nowMs ?? 0)
			? $.evolve(openedOverride($.model, schedule, startMs, endMs))
			: $.model
	},
	ClickedNewOverride: ($) => {
		const schedule = scheduleValueOf($.queries.schedule)
		const start = Math.ceil(($.model.nowMs ?? 0) / HOUR_MS) * HOUR_MS
		return schedule === null
			? $.model
			: $.evolve(openedOverride($.model, schedule, start, start + 8 * HOUR_MS))
	},
	// Escape and Cancel are ignored while the create runs.
	RequestedCloseOverrideDialog: ($) =>
		$.model.isCreatingOverride ? $.model : $.evolve({ isOverrideOpen: false }),
	ChangedOverrideUser: ($, { value }) =>
		$.evolve({ overrideDraft: { ...$.model.overrideDraft, userId: value } }),
	ChangedOverrideStart: ($, { value }) =>
		$.evolve({ overrideDraft: { ...$.model.overrideDraft, startsAt: value, startMs: null } }),
	ChangedOverrideEnd: ($, { value }) =>
		$.evolve({ overrideDraft: { ...$.model.overrideDraft, endsAt: value, endMs: null } }),
	ClickedCreateOverride: ($) => {
		const schedule = scheduleValueOf($.queries.schedule)
		const scheduleId = scheduleIdOf($.props)
		if (schedule === null || scheduleId === null || $.model.isCreatingOverride) return $.model
		return Option.match(overridePayload($.model.overrideDraft, schedule.time_zone, $.model.nowMs ?? 0), {
			onNone: () => $.evolve({ isShowingOverrideErrors: true }),
			onSome: (payload) =>
				$.evolve({ isCreatingOverride: true, overrideError: null }).run(
					CreateOverride.make({ openCount: $.model.overrideOpenCount, scheduleId, payload }),
				),
		})
	},
	SucceededCreateOverride: ($, { openCount }) =>
		openCount !== $.model.overrideOpenCount
			? $.model
			: $.evolve({ isCreatingOverride: false, isOverrideOpen: false }).run(
					RefreshAfterOverrideWrite.make({}),
					toast("success", "Override created"),
				),
	FailedCreateOverride: ($, { openCount, failure }) =>
		openCount !== $.model.overrideOpenCount
			? $.model
			: $.evolve({ isCreatingOverride: false, overrideError: failure.message }),
	ClickedDeleteOverride: ($, { overrideId }) =>
		$.model.deletingOverrideId !== null || !canManageOnCall($.props, $.queries.grants)
			? $.model
			: $.evolve({ confirmDeleteOverrideId: overrideId, isDeleteOverrideOpen: true }),
	// The dialog ignores dismissal while the delete is in flight.
	RequestedCloseDeleteOverrideDialog: ($) =>
		$.model.deletingOverrideId !== null ? $.model : $.evolve({ isDeleteOverrideOpen: false }),
	ClickedConfirmDeleteOverride: ($) => {
		const overrideId = $.model.confirmDeleteOverrideId
		const scheduleId = scheduleIdOf($.props)
		return overrideId === null ||
			!$.model.isDeleteOverrideOpen ||
			$.model.deletingOverrideId !== null ||
			scheduleId === null
			? $.model
			: $.evolve({ deletingOverrideId: overrideId }).run(
					DeleteOverride.make({ scheduleId, overrideId }),
				)
	},
	SucceededDeleteOverride: ($) =>
		$.evolve({ deletingOverrideId: null, isDeleteOverrideOpen: false }).run(
			toast("success", "Override deleted"),
		),
	FailedDeleteOverride: ($, { failure }) =>
		$.evolve({ deletingOverrideId: null, isDeleteOverrideOpen: false }).run(
			toast("error", "Couldn't delete the override", failure.message),
		),
	ClickedCreateCalendarFeed: ($) => {
		const change = feedChange($.model, scheduleIdOf($.props), "create")
		return change === null ? $.model : $.evolve({ isChangingCalendarFeed: true }).run(change)
	},
	ClickedReplaceCalendarFeed: ($) => $.evolve({ calendarFeedAction: "replace", isCalendarFeedOpen: true }),
	ClickedTurnOffCalendarFeed: ($) => $.evolve({ calendarFeedAction: "off", isCalendarFeedOpen: true }),
	// Escape and Cancel are ignored while the change runs.
	RequestedCloseCalendarFeedDialog: ($) =>
		$.model.isChangingCalendarFeed ? $.model : $.evolve({ isCalendarFeedOpen: false }),
	// A confirm after leaving has no question to answer.
	ClickedConfirmCalendarFeed: ($) => {
		const change = feedChange($.model, scheduleIdOf($.props), $.model.calendarFeedAction)
		return change === null || !$.model.isCalendarFeedOpen
			? $.model
			: $.evolve({ isChangingCalendarFeed: true }).run(change)
	},
	SucceededCreateCalendarFeed: ($, { feed }) =>
		$.evolve({
			isChangingCalendarFeed: false,
			isCalendarFeedOpen: false,
			calendarFeed: {
				url: feed.url,
				createdAt: feed.created_at,
				ended: calendarFeedSince($.model.calendarFeed, scheduleValueOf($.queries.schedule)),
				isConfirmed: false,
			},
		}).run(toast("success", "Calendar link created")),
	FailedCreateCalendarFeed: ($, { failure }) =>
		failure.code !== CALENDAR_FEED_EXISTS_CODE
			? $.evolve({ isChangingCalendarFeed: false }).run(
					toast("error", "Couldn't create the calendar link", failure.message),
				)
			: // Someone else made a link since this page read the schedule: show theirs, and leave
				// replacing it (which ends it) to a deliberate click.
				$.evolve({ isChangingCalendarFeed: false, calendarFeed: null }).run(
					RefreshScheduleHeader.make({}),
					toast(
						"error",
						"This schedule already has a calendar link",
						"Someone made one since you opened this page. Replace it only if you need a new link: that ends theirs.",
					),
				),
	SucceededDeleteCalendarFeed: ($) =>
		$.evolve({
			isChangingCalendarFeed: false,
			isCalendarFeedOpen: false,
			calendarFeed: {
				url: null,
				createdAt: null,
				ended: calendarFeedSince($.model.calendarFeed, scheduleValueOf($.queries.schedule)),
				isConfirmed: false,
			},
		}).run(toast("success", "Calendar link turned off")),
	FailedDeleteCalendarFeed: ($, { failure }) =>
		$.evolve({ isChangingCalendarFeed: false }).run(
			toast("error", "Couldn't turn off the calendar link", failure.message),
		),
}

/** The override dialog opened over a range: a clicked shift's, or the next hour's. */
const openedOverride = (model: ScheduleModel, schedule: V2OnCallSchedule, startMs: number, endMs: number) => {
	// An override cannot lie wholly in the past: one over a running shift starts now.
	const fromMs = Math.max(startMs, model.nowMs ?? startMs)
	return {
		isOverrideOpen: true,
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
	}
}

/** The write the feed section or its dialog asked for; `null` while one runs. */
const feedChange = (model: ScheduleModel, scheduleId: OnCallScheduleId | null, action: Change) =>
	model.isChangingCalendarFeed || scheduleId === null
		? null
		: action === "off"
			? DeleteCalendarFeed.make({ scheduleId })
			: CreateCalendarFeed.make({ scheduleId, replace: action === "replace" })
