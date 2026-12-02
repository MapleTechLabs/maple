// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The schedule page's messages, and the writes and clock read that answer with them. */
import { OnCallOverrideId, OnCallScheduleId } from "@maple/domain/http"
import { V2OnCallCalendarFeed, V2OnCallOverrideCreateParams, V2OnCallSchedule } from "@maple/domain/http/v2"
import { Command, UiSchema } from "@effect/ui"
import { LoadFailure } from "@maple/views/data/load-failure"
import { Clock, Effect, Schema } from "effect"
import { RangeDays } from "../../../../page/alerts/shared/coverage-preview"
import {
	createCalendarFeed,
	createOverride,
	deleteCalendarFeed,
	deleteOverride,
} from "../../../../page/alerts/shared/oncall-schedules"
import { MapleApiV2Client } from "../../../../platform/api-clients"
import { OnCallOverridesTag, RetrieveOnCallSchedule } from "../../../queries/oncall"

export const ScheduleMessage = UiSchema.TaggedEnum({
	ReadClock: { nowMs: Schema.Number },
	/** The schedule read settled with this answer. */
	ReadSchedule: { schedule: V2OnCallSchedule },
	ClickedRetry: {},
	ClickedRetryShifts: {},
	ClickedRetryOverrides: {},
	ClickedPreviousWeek: {},
	ClickedNextWeek: {},
	ClickedThisWeek: {},
	PickedRange: { days: RangeDays },
	/** A gap in the summary: its bar on the calendar takes focus. */
	ClickedGap: { index: Schema.Number },
	/** A final shift's bar: an override over its whole range, for someone else to cover. */
	ClickedShift: { startMs: Schema.Number, endMs: Schema.Number },
	ClickedNewOverride: {},
	RequestedCloseOverrideDialog: {},
	ChangedOverrideUser: { value: Schema.String },
	ChangedOverrideStart: { value: Schema.String },
	ChangedOverrideEnd: { value: Schema.String },
	ClickedCreateOverride: {},
	SucceededCreateOverride: { openCount: Schema.Number },
	FailedCreateOverride: { openCount: Schema.Number, failure: LoadFailure },
	ClickedDeleteOverride: { overrideId: OnCallOverrideId },
	RequestedCloseDeleteOverrideDialog: {},
	ClickedConfirmDeleteOverride: {},
	SucceededDeleteOverride: {},
	FailedDeleteOverride: { failure: LoadFailure },
	/** Make the calendar link; with one already made, the dialog asks first. */
	ClickedCreateCalendarFeed: {},
	ClickedReplaceCalendarFeed: {},
	ClickedTurnOffCalendarFeed: {},
	RequestedCloseCalendarFeedDialog: {},
	ClickedConfirmCalendarFeed: {},
	SucceededCreateCalendarFeed: { feed: V2OnCallCalendarFeed },
	FailedCreateCalendarFeed: { failure: LoadFailure },
	SucceededDeleteCalendarFeed: {},
	FailedDeleteCalendarFeed: { failure: LoadFailure },
})
export type ScheduleMessage = typeof ScheduleMessage.Type
const Msg = ScheduleMessage

/** The clock, read when the page opens: the calendar's range and the now line count from it. */
export const ReadScheduleClock = Command.make("schedule/ReadClock", {}, () =>
	Effect.map(Clock.currentTimeMillis, (nowMs) => Msg.ReadClock({ nowMs })),
)

/**
 * Puts one person on call over a range. The page reads the overrides, shifts and header again on
 * success only (`RefreshAfterOverrideWrite`), so a refused create reads nothing.
 */
export class CreateOverride extends Command.Service<CreateOverride>()("oncall/CreateOverride", {
	args: { openCount: Schema.Number, scheduleId: OnCallScheduleId, payload: V2OnCallOverrideCreateParams },
	success: ScheduleMessage,
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			Effect.service(MapleApiV2Client),
			(client) =>
				({ openCount, scheduleId, payload }) =>
					createOverride(scheduleId, payload).pipe(
						Effect.provideService(MapleApiV2Client, client),
						Effect.match({
							onSuccess: () => Msg.SucceededCreateOverride({ openCount }),
							onFailure: (failure) => Msg.FailedCreateOverride({ openCount, failure }),
						}),
					),
		),
	)
}

/** Deletes an override. Either way the list is read again: a 404 means someone else removed it. */
export class DeleteOverride extends Command.Service<DeleteOverride>()("oncall/DeleteOverride", {
	args: { scheduleId: OnCallScheduleId, overrideId: OnCallOverrideId },
	success: ScheduleMessage,
	invalidates: () => [OnCallOverridesTag, RetrieveOnCallSchedule],
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			Effect.service(MapleApiV2Client),
			(client) =>
				({ scheduleId, overrideId }) =>
					deleteOverride(scheduleId, overrideId).pipe(
						Effect.provideService(MapleApiV2Client, client),
						Effect.match({
							onSuccess: () => Msg.SucceededDeleteOverride(),
							onFailure: (failure) => Msg.FailedDeleteOverride({ failure }),
						}),
					),
		),
	)
}

/**
 * Makes the calendar link. A plain create never replaces: the server refuses it when someone else
 * made a link since this page read the schedule.
 */
export class CreateCalendarFeed extends Command.Service<CreateCalendarFeed>()("oncall/CreateCalendarFeed", {
	args: { scheduleId: OnCallScheduleId, replace: Schema.Boolean },
	success: ScheduleMessage,
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			Effect.service(MapleApiV2Client),
			(client) =>
				({ scheduleId, replace }) =>
					createCalendarFeed(scheduleId, replace).pipe(
						Effect.provideService(MapleApiV2Client, client),
						Effect.match({
							onSuccess: (feed) => Msg.SucceededCreateCalendarFeed({ feed }),
							onFailure: (failure) => Msg.FailedCreateCalendarFeed({ failure }),
						}),
					),
		),
	)
}

/** Turns the calendar link off. */
export class DeleteCalendarFeed extends Command.Service<DeleteCalendarFeed>()("oncall/DeleteCalendarFeed", {
	args: { scheduleId: OnCallScheduleId },
	success: ScheduleMessage,
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			Effect.service(MapleApiV2Client),
			(client) =>
				({ scheduleId }) =>
					deleteCalendarFeed(scheduleId).pipe(
						Effect.provideService(MapleApiV2Client, client),
						Effect.match({
							onSuccess: () => Msg.SucceededDeleteCalendarFeed(),
							onFailure: (failure) => Msg.FailedDeleteCalendarFeed({ failure }),
						}),
					),
		),
	)
}
