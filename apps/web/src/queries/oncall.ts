// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** On-call reads: a schedule, its overrides, the org's members and the browser's zone. */
import { OnCallScheduleId } from "@maple/domain/http"
import { V2OnCallOverride, V2OnCallSchedule, V2OnCallShifts } from "@maple/domain/http/v2"
import { Command, Query } from "effect/ui"
import { Effect, Schema } from "effect"
import { LoadFailure } from "@maple/views/data/load-failure"
import { listOverrides, listShifts, retrieveOnCallSchedule } from "../pages/alerts/model/shared/oncall-schedules"
import { listOrgMembers, OrgMember } from "../pages/alerts/model/shared/org-members"
import { browserZone } from "../platform/time-zone"

/** Every query of on-call schedules and their overrides; a schedule write invalidates it. */
export const OnCallSchedulesTag = Query.Tag("oncallSchedules")

/** Every query of a schedule's overrides; an override write invalidates it. */
export const OnCallOverridesTag = Query.Tag("oncallOverrides")

/** One on-call schedule. */
export class RetrieveOnCallSchedule extends Query.Service<RetrieveOnCallSchedule>()(
	"maple/RetrieveOnCallSchedule",
	{
		args: { orgId: Schema.String, scheduleId: OnCallScheduleId },
		success: V2OnCallSchedule,
		error: LoadFailure,
		staleTime: "30 seconds",
		tags: [OnCallSchedulesTag],
	},
) {
	static readonly layer = this.toLayer(({ scheduleId }) => retrieveOnCallSchedule(scheduleId))
}

/** A schedule's overrides that have not ended. */
export class ListScheduleOverrides extends Query.Service<ListScheduleOverrides>()(
	"maple/ListScheduleOverrides",
	{
		args: { orgId: Schema.String, scheduleId: OnCallScheduleId },
		success: Schema.Array(V2OnCallOverride),
		error: LoadFailure,
		staleTime: "30 seconds",
		tags: [OnCallSchedulesTag, OnCallOverridesTag],
	},
) {
	static readonly layer = this.toLayer(({ scheduleId }) => listOverrides(scheduleId))
}

/**
 * A schedule's shifts over a range, by layer and the final row. Overrides change them, so an
 * override write invalidates them with the overrides.
 */
export class ListOnCallShifts extends Query.Service<ListOnCallShifts>()("maple/ListOnCallShifts", {
	args: { orgId: Schema.String, scheduleId: OnCallScheduleId, fromMs: Schema.Number, toMs: Schema.Number },
	success: V2OnCallShifts,
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [OnCallSchedulesTag, OnCallOverridesTag],
}) {
	static readonly layer = this.toLayer(({ scheduleId, fromMs, toMs }) =>
		listShifts(scheduleId, fromMs, toMs),
	)
}

/** Reads the schedule alone again: its header's "on call now" after a handoff, or Try again. */
export class RefreshScheduleHeader extends Command.Service<RefreshScheduleHeader>()("oncall/RefreshHeader", {
	invalidates: () => [RetrieveOnCallSchedule],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

/** Reads a schedule's shifts again (the calendar's Try again). */
export class RefreshScheduleShifts extends Command.Service<RefreshScheduleShifts>()("oncall/RefreshShifts", {
	invalidates: () => [ListOnCallShifts],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

/** After an override write: the overrides, the shifts they change and the header's "on call now". */
export class RefreshAfterOverrideWrite extends Command.Service<RefreshAfterOverrideWrite>()(
	"oncall/RefreshAfterOverrideWrite",
	{ invalidates: () => [OnCallOverridesTag, RetrieveOnCallSchedule] },
) {
	static readonly layer = this.toLayer(() => Effect.void)
}

/** The org's members, for picking who is on call; the failure is the directory's own words. */
export class ListOrgMembers extends Query.Service<ListOrgMembers>()("maple/ListOrgMembers", {
	args: { orgId: Schema.String },
	success: Schema.Array(OrgMember),
	error: Schema.String,
	staleTime: "5 minutes",
}) {
	static readonly layer = this.toLayer(() => listOrgMembers)
}

/** The browser's own zone, a new schedule's default. */
export class BrowserTimeZone extends Query.Service<BrowserTimeZone>()("maple/BrowserTimeZone", {
	args: {},
	success: Schema.String,
	staleTime: "1 hour",
}) {
	static readonly layer = this.toLayer(() => browserZone)
}

/** Reads a schedule and its overrides again (Try again). */
export class RefreshOnCallSchedule extends Command.Service<RefreshOnCallSchedule>()("oncall/Refresh", {
	invalidates: () => [OnCallSchedulesTag],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

/** Reads a schedule's overrides again (the preview's Try again). */
export class RefreshScheduleOverrides extends Command.Service<RefreshScheduleOverrides>()(
	"oncall/RefreshOverrides",
	{ invalidates: () => [OnCallOverridesTag] },
) {
	static readonly layer = this.toLayer(() => Effect.void)
}
