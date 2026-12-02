/** The on-call schedule page's states, as answers and edits both page versions are drawn from. */
import type { V2OnCallOverride, V2OnCallSchedule } from "@maple/domain/http/v2"
import * as Policy from "@maple/domain/policy"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Option } from "effect"
import type { RangeDays } from "../../../../page/alerts/shared/coverage-preview"
import type { OrgMember } from "../../../../page/alerts/shared/org-members"
import {
	checkoutOverrides,
	checkoutSchedule,
	DST_NOW,
	formerMemberId,
	memberId,
	ONCALL_NOW,
	oncallMembers,
	populatedSchedules,
	schedulePublicId,
} from "../../../../page/alerts/shared/oncall-test-fixtures"
import { msIso } from "../../../../page/kit/alert-time"

export type Answer<A> = Readonly<{ ok: A }> | Readonly<{ failed: LoadFailure }> | undefined

/**
 * What the viewer did on the loaded page, in order. `override` opens the dialog on the next hour,
 * `pick` picks someone in it, `create` tries it, `feed-*` work the calendar link.
 */
export type ScheduleEdit =
	| "override"
	| "pick"
	| "create"
	| "create-failed"
	| "delete"
	| "confirm-delete"
	| "feed-create"
	| "feed-made"
	| "feed-replace"
	| "feed-off"
	| "feed-confirm"

export type ScheduleAnswers = Readonly<{
	/** The URL's raw id; absent is the checkout schedule's. */
	rawScheduleId?: string | undefined
	nowMs?: number | undefined
	grants?: ReadonlyArray<Policy.Permission> | undefined
	schedule?: Answer<V2OnCallSchedule> | undefined
	overrides?: Answer<ReadonlyArray<V2OnCallOverride>> | undefined
	/** `ok`: the checkout shifts over the range the page asks for. */
	shifts?: "ok" | Readonly<{ failed: LoadFailure }> | undefined
	members?: ReadonlyArray<OrgMember> | "failed" | undefined
	weekOffset?: number | undefined
	rangeDays?: RangeDays | undefined
	edits?: ReadonlyArray<ScheduleEdit> | undefined
}>

export const ENGINEER = Policy.grantsOf(["org:engineer"])
export const MEMBER = Policy.grantsOf(["org:member"])
export const failure = toLoadFailure(new Error("The schedule store timed out."))
export const goneFailure: LoadFailure = {
	...failure,
	code: "oncall_schedule_not_found",
	message: "On-call schedule not found.",
}
export const feedExistsFailure: LoadFailure = {
	...failure,
	code: "oncall_calendar_feed_exists",
	message: "The schedule's calendar feed already has a link.",
}

/** The checkout schedule's calendar link, made twelve days before the clock. */
export const FEED_ON_SINCE = msIso(ONCALL_NOW - 12 * 86_400_000)

/** The schedule with nobody on call now. */
export const GAP_SCHEDULE: V2OnCallSchedule = Option.getOrThrow(
	Arr.findFirst(populatedSchedules(ONCALL_NOW), (schedule) => schedule.on_call_now == null),
)

/** The checkout schedule with everything read, on an engineer's session. */
export const loadedSchedule = (fields: ScheduleAnswers = {}): ScheduleAnswers => {
	const nowMs = fields.nowMs ?? ONCALL_NOW
	return {
		grants: ENGINEER,
		schedule: { ok: checkoutSchedule(nowMs) },
		overrides: { ok: checkoutOverrides(nowMs) },
		shifts: "ok",
		members: oncallMembers,
		...fields,
	}
}

const feedOn = (fields: ScheduleAnswers = {}) =>
	loadedSchedule({ schedule: { ok: checkoutSchedule(ONCALL_NOW, [], FEED_ON_SINCE) }, ...fields })

export const SCHEDULE_STATES: ReadonlyArray<readonly [string, ScheduleAnswers]> = [
	["loading", { grants: ENGINEER }],
	["bad-id", { grants: ENGINEER, rawScheduleId: "not-a-schedule" }],
	["not-found", { grants: ENGINEER, schedule: { failed: goneFailure } }],
	["failed", { grants: ENGINEER, schedule: { failed: failure } }],
	["schedule-only", { grants: ENGINEER, schedule: { ok: checkoutSchedule(ONCALL_NOW) } }],
	["loaded", loadedSchedule()],
	["member", loadedSchedule({ grants: MEMBER })],
	["members-loading", loadedSchedule({ members: undefined })],
	[
		"departed",
		loadedSchedule({ schedule: { ok: checkoutSchedule(ONCALL_NOW, [memberId(0), formerMemberId]) } }),
	],
	[
		"departed-member",
		loadedSchedule({ grants: MEMBER, schedule: { ok: checkoutSchedule(ONCALL_NOW, [formerMemberId]) } }),
	],
	["nobody-on-call", loadedSchedule({ schedule: { ok: GAP_SCHEDULE } })],
	["dst-week", loadedSchedule({ nowMs: DST_NOW })],
	["next-week", loadedSchedule({ weekOffset: 1 })],
	["week-loading", loadedSchedule({ weekOffset: 1, shifts: undefined })],
	["four-weeks", loadedSchedule({ rangeDays: "28" })],
	["past-weeks", loadedSchedule({ weekOffset: -2 })],
	["shifts-failed", loadedSchedule({ shifts: { failed: failure } })],
	["overrides-loading", loadedSchedule({ overrides: undefined })],
	["overrides-failed", loadedSchedule({ overrides: { failed: failure } })],
	["overrides-empty", loadedSchedule({ overrides: { ok: [] } })],
	["override", loadedSchedule({ edits: ["override"] })],
	["override-picked", loadedSchedule({ edits: ["override", "pick"] })],
	["override-issue", loadedSchedule({ edits: ["override", "create"] })],
	["override-creating", loadedSchedule({ edits: ["override", "pick", "create"] })],
	["override-failed", loadedSchedule({ edits: ["override", "pick", "create", "create-failed"] })],
	["override-no-members", loadedSchedule({ members: "failed", edits: ["override"] })],
	["delete-override", loadedSchedule({ edits: ["delete"] })],
	["deleting-override", loadedSchedule({ edits: ["delete", "confirm-delete"] })],
	["feed-creating", loadedSchedule({ edits: ["feed-create"] })],
	["feed-made", loadedSchedule({ edits: ["feed-create", "feed-made"] })],
	["feed-on", feedOn()],
	["feed-on-member", feedOn({ grants: MEMBER })],
	["feed-replace", feedOn({ edits: ["feed-replace"] })],
	["feed-replacing", feedOn({ edits: ["feed-replace", "feed-confirm"] })],
	["feed-off", feedOn({ edits: ["feed-off"] })],
]

/** The schedule the URL names, for answers that do not say. */
export const DEFAULT_RAW_ID = schedulePublicId(1)
