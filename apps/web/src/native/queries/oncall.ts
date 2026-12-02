// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** On-call reads: a schedule, its overrides, the org's members and the browser's zone. */
import { OnCallScheduleId } from "@maple/domain/http"
import { V2OnCallOverride, V2OnCallSchedule } from "@maple/domain/http/v2"
import { Command, Query } from "@effect/ui"
import { Effect, Schema } from "effect"
import { LoadFailure } from "@maple/views/data/load-failure"
import { listOverrides, retrieveOnCallSchedule } from "../../page/alerts/shared/oncall-schedules"
import { listOrgMembers, OrgMember } from "../../page/alerts/shared/org-members"
import { browserZone } from "../../platform/time-zone"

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
