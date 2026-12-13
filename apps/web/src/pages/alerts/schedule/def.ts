// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The on-call schedule page's component: props, Model, reads, and what is derived from them. */
import { OnCallOverrideId, type OnCallScheduleId } from "@maple/domain/http"
import type { V2OnCallSchedule } from "@maple/domain/http/v2"
import * as Policy from "@maple/domain/policy"
import { Html } from "effect/ui/html"
import { zonedDayStart } from "@maple/views/kit/ShiftTimeline"
import { Number as Num, Option, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { DEFAULT_RANGE_DAYS, RangeDays } from "../model/shared/coverage-preview"
import { oncallTabHref, scheduleIdFromUrl } from "../model/shared/oncall-schedules"
import type { BreadcrumbEntry } from "../../../breadcrumb"
import { nativePageProps } from "../../../context"
import {
	ListOnCallShifts,
	ListOrgMembers,
	ListScheduleOverrides,
	RetrieveOnCallSchedule,
} from "../../../queries/oncall"
import { ReadSessionGrants } from "../../../queries/session-grants"
import { ScheduleMessage as Msg } from "./messages"
import { successValueOf as valueOf } from "../../../queries/result"

/** `scheduleId` is the URL segment as written. */
export const ScheduleProps = nativePageProps({ scheduleId: Schema.String })
export type ScheduleProps = typeof ScheduleProps.Type

/** The H1 names the schedule, so the trail stops at the tab. */
export const SCHEDULE_BREADCRUMBS: ReadonlyArray<BreadcrumbEntry> = [
	{ label: "Alerts", href: "/alerts" },
	{ label: "On-call", href: oncallTabHref() },
]

export const OVERRIDE_DIALOG_ID = "schedule-override"
export const DELETE_OVERRIDE_DIALOG_ID = "schedule-delete-override"
export const CALENDAR_FEED_DIALOG_ID = "schedule-calendar-feed"

/** The calendar steps a week of the schedule zone's days at a time. */
export const CALENDAR_DAYS = 7

/** Prefixes the calendar's gap bar ids. */
export const CALENDAR_SCOPE = "schedule-calendar"

/**
 * The shifts are read this far past either edge: the API clips shifts to the range it is asked,
 * so a shift crossing the week's edge keeps its real bounds (a custom layer's longest is 14 days).
 */
export const SHIFT_READ_MARGIN_MS = Num.multiply(14, 86_400_000)

/** The override form as typed: who, and from when to when on the schedule zone's wall clock. */
export const OverrideDraft = Schema.Struct({
	userId: Schema.String,
	startsAt: Schema.String,
	endsAt: Schema.String,
	/** The exact instants the dialog opened on, sent back until their text is edited. */
	startMs: Schema.NullOr(Schema.Number),
	endMs: Schema.NullOr(Schema.Number),
})
export type OverrideDraft = typeof OverrideDraft.Type

/**
 * What this page did to the calendar feed since the schedule was read: the link just made (shown
 * once, never read back) and when, or `createdAt: null` once turned off. `ended` is when the link
 * that change ended was made, so a read that still shows it is known to be old. `isConfirmed`: a
 * read has shown this link, so a later read without it means it was turned off.
 */
export const LocalCalendarFeed = Schema.Struct({
	url: Schema.NullOr(Schema.String),
	createdAt: Schema.NullOr(Schema.String),
	ended: Schema.NullOr(Schema.String),
	isConfirmed: Schema.Boolean,
})
export type LocalCalendarFeed = typeof LocalCalendarFeed.Type

/** The schedule the URL names; `null` when the segment is not a schedule id. */
export const scheduleIdOf = (props: ScheduleProps): OnCallScheduleId | null =>
	Option.getOrNull(scheduleIdFromUrl(props.scheduleId))

const scheduleArgs = ({ props }: { readonly props: ScheduleProps }) => {
	const scheduleId = scheduleIdOf(props)
	return scheduleId === null ? undefined : { orgId: props.context.orgId, scheduleId }
}

/** The schedule as last read, kept through a failed re-read. */
export const scheduleValueOf = <E>(result: AsyncResult.AsyncResult<V2OnCallSchedule, E>) =>
	Option.getOrNull(AsyncResult.value(result))

/** The calendar's range: whole days on the schedule's own clock. */
export const rangeOf = (
	model: Readonly<{ nowMs: number | null; weekOffset: number; rangeDays: RangeDays }>,
	schedule: V2OnCallSchedule | null,
): Readonly<{ fromMs: number; toMs: number }> | null =>
	schedule === null || model.nowMs === null
		? null
		: {
				fromMs: zonedDayStart(
					model.nowMs,
					schedule.time_zone,
					Num.multiply(model.weekOffset, CALENDAR_DAYS),
				),
				toMs: zonedDayStart(
					model.nowMs,
					schedule.time_zone,
					Num.sum(Num.multiply(model.weekOffset, CALENDAR_DAYS), Number(model.rangeDays)),
				),
			}

/** The range the shifts are read over: the calendar's, widened by the margin. */
export const readRangeOf = (...args: Parameters<typeof rangeOf>) => {
	const range = rangeOf(...args)
	return range === null
		? null
		: {
				fromMs: Num.subtract(range.fromMs, SHIFT_READ_MARGIN_MS),
				toMs: Num.sum(range.toMs, SHIFT_READ_MARGIN_MS),
			}
}

export const ScheduleDef = Html.component({
	name: "SchedulePage",
	props: ScheduleProps,
	model: Schema.Struct({
		/** The clock, read on entry and by the hub cadence's tick. */
		nowMs: Schema.NullOr(Schema.Number),
		/** Weeks from this one the calendar shows: 0 is the week starting today. */
		weekOffset: Schema.Number,
		/** How many days the calendar shows from its week's first day. */
		rangeDays: RangeDays,
		/** The clock when the schedule was last read; a failed re-read leaves it. */
		scheduleReadAtMs: Schema.NullOr(Schema.Number),
		/** When the clock last asked for the schedule again; a failing read waits out the max age. */
		scheduleAskedAtMs: Schema.NullOr(Schema.Number),
		isOverrideOpen: Schema.Boolean,
		overrideDraft: OverrideDraft,
		isShowingOverrideErrors: Schema.Boolean,
		isCreatingOverride: Schema.Boolean,
		overrideError: Schema.NullOr(Schema.String),
		/** Bumped on every open: a create's result only settles the dialog it was sent from. */
		overrideOpenCount: Schema.Number,
		isDeleteOverrideOpen: Schema.Boolean,
		/** The override the delete dialog names; kept while it closes. */
		confirmDeleteOverrideId: Schema.NullOr(OnCallOverrideId),
		deletingOverrideId: Schema.NullOr(OnCallOverrideId),
		calendarFeed: Schema.NullOr(LocalCalendarFeed),
		isChangingCalendarFeed: Schema.Boolean,
		isCalendarFeedOpen: Schema.Boolean,
		/** What the feed dialog confirms: both end the link calendar apps already hold. */
		calendarFeedAction: Schema.Literals(["replace", "off"]),
	}),
	message: Msg,
	queries: {
		schedule: {
			query: RetrieveOnCallSchedule,
			args: scheduleArgs,
			// A settled read reconciles the calendar feed and restarts the header's clock.
			onChange: (result) =>
				AsyncResult.isSuccess(result) && !result.waiting
					? Msg.ReadSchedule({ schedule: result.value })
					: undefined,
		},
		shifts: {
			query: ListOnCallShifts,
			args: ({ props, model, queries }) => {
				const scheduleId = scheduleIdOf(props)
				const range = readRangeOf(model, scheduleValueOf(queries.schedule))
				return scheduleId === null || range === null
					? undefined
					: { orgId: props.context.orgId, scheduleId, ...range }
			},
		},
		overrides: { query: ListScheduleOverrides, args: scheduleArgs },
		members: { query: ListOrgMembers, args: ({ props }) => ({ orgId: props.context.orgId }) },
		// Self-hosted mode has no session and holds every permission.
		grants: {
			query: ReadSessionGrants,
			args: ({ props }) => (props.context.requiresSession ? { orgId: props.context.orgId } : undefined),
		},
	},
})

export type Queries = Parameters<Parameters<typeof ScheduleDef.view>[0]>[0]["queries"]
export type ScheduleModel = Parameters<Parameters<typeof ScheduleDef.view>[0]>[1]

export const ENTRY_MODEL: ScheduleModel = {
	nowMs: null,
	weekOffset: 0,
	rangeDays: DEFAULT_RANGE_DAYS,
	scheduleReadAtMs: null,
	scheduleAskedAtMs: null,
	isOverrideOpen: false,
	overrideDraft: { userId: "", startsAt: "", endsAt: "", startMs: null, endMs: null },
	isShowingOverrideErrors: false,
	isCreatingOverride: false,
	overrideError: null,
	overrideOpenCount: 0,
	isDeleteOverrideOpen: false,
	confirmDeleteOverrideId: null,
	deletingOverrideId: null,
	calendarFeed: null,
	isChangingCalendarFeed: false,
	isCalendarFeedOpen: false,
	calendarFeedAction: "replace",
}

export { valueOf }

/** The viewer's grants: all of them without a session, none before it answers. */
export const grantsOf = (props: ScheduleProps, grants: Queries["grants"]): ReadonlyArray<Policy.Permission> =>
	!props.context.requiresSession ? Policy.allPermissions : (valueOf(grants) ?? [])

export const canManageOnCall = (props: ScheduleProps, grants: Queries["grants"]) =>
	Policy.can(grantsOf(props, grants), "oncall:manage")
