import { Schema } from "effect"
import {
	UserActivityItem,
	UserCalendarDay,
	UserEventItem,
	UserIssueItem,
	UserLogItem,
	UserMcpSessionItem,
	UserOperationItem,
	UserProfileItem,
	UserSessionItem,
	UserTraceItem,
	UsersGroupItem,
} from "@maple/domain/http"
import { KeyedSchema } from "@maple/views/data/keyed"
import { LoadFailure } from "@maple/views/data/load-failure"
import { TimeWindow } from "../../../data/time-range"
import { UserDetailSearch } from "../../../route/search"
import * as TimeRangePicker from "../../kit/time-range-picker"

export type Search = typeof UserDetailSearch.Type

/** The overview's profile: `null` when nothing in the window and scope carries the user. */
export const ProfileData = Schema.Struct({ profile: Schema.NullOr(UserProfileItem) })
export type ProfileData = typeof ProfileData.Type

/** The overview's activity: the tabs' rows and the merged timeline. */
export const ActivityData = Schema.Struct({
	sessions: Schema.Array(UserSessionItem),
	events: Schema.Array(UserEventItem),
	mcpSessions: Schema.Array(UserMcpSessionItem),
	activity: Schema.Array(UserActivityItem),
})
export type ActivityData = typeof ActivityData.Type

/** `getUserTraces`: the Traces tab's requests, read only while the tab is open. */
export const TracesData = Schema.Struct({
	traces: Schema.Array(UserTraceItem),
	operations: Schema.Array(UserOperationItem),
})
export type TracesData = typeof TracesData.Type

/** The overview's issues: the Errors tab, and the timeline's error rows. */
export const IssuesData = Schema.Struct({ issues: Schema.Array(UserIssueItem), attributed: Schema.Boolean })
export type IssuesData = typeof IssuesData.Type

/** `getUserOverview`: the profile, the activity and the issues, one request filling all three slots. */
export const OverviewData = Schema.Struct({
	profile: ProfileData,
	activity: ActivityData,
	issues: IssuesData,
})
export type OverviewData = typeof OverviewData.Type

/** The user's group over the window: its users and their totals; `null` when the read found none. */
export const GroupStatsData = Schema.Struct({ group: Schema.NullOr(UsersGroupItem) })
export type GroupStatsData = typeof GroupStatsData.Type

/** `getUserLogs`: the Logs tab's lines, read only while the tab is open. */
export const LogsData = Schema.Struct({ logs: Schema.Array(UserLogItem) })
export type LogsData = typeof LogsData.Type

/** `getUserCalendar`: the user's active days over the last year, read while Activity is open. */
export const CalendarData = Schema.Struct({ days: Schema.Array(UserCalendarDay), indexed: Schema.Boolean })
export type CalendarData = typeof CalendarData.Type

export const Model = Schema.Struct({
	userId: Schema.String,
	search: UserDetailSearch,
	window: Schema.NullOr(TimeWindow),
	/** The time zone `window` was resolved in: a new zone re-resolves it. */
	windowZone: Schema.NullOr(Schema.String),
	nowMs: Schema.Number,
	profile: KeyedSchema(ProfileData, LoadFailure),
	activity: KeyedSchema(ActivityData, LoadFailure),
	issues: KeyedSchema(IssuesData, LoadFailure),
	traces: KeyedSchema(TracesData, LoadFailure),
	logs: KeyedSchema(LogsData, LoadFailure),
	calendar: KeyedSchema(CalendarData, LoadFailure),
	/** Read once the profile names a group. */
	groupStats: KeyedSchema(GroupStatsData, LoadFailure),
	timePicker: TimeRangePicker.Model,
	refreshVersion: Schema.Number,
	isReloading: Schema.Boolean,
})
export type Model = typeof Model.Type
