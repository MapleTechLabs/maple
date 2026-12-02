// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The schedule form's messages, and the writes that answer with them. */
import { OnCallScheduleId, OnCallWeekday, UserId } from "@maple/domain/http"
import { V2OnCallSchedule, V2OnCallScheduleCreateParams } from "@maple/domain/http/v2"
import { Command, UiSchema } from "@effect/ui"
import { Clock, Effect, Schema } from "effect"
import { LoadFailure } from "@maple/views/data/load-failure"
import { MapleApiV2Client } from "../../../../platform/api-clients"
import { RangeDays } from "../../../../page/alerts/shared/coverage-preview"
import { saveOnCallSchedule } from "../../../../page/alerts/shared/oncall-schedules"
import { RotationKind } from "../../../../page/alerts/shared/schedule-draft"
import { OnCallSchedulesTag } from "../../../queries/oncall"

export const Direction = Schema.Literals(["up", "down"])
export type Direction = typeof Direction.Type

/** A layer's text fields. */
export const LayerField = Schema.Literals(["name", "handoffTime", "lengthHours", "startsAt"])
export type LayerField = typeof LayerField.Type

export const ScheduleFormMessage = UiSchema.TaggedEnum({
	ReadClock: { nowMs: Schema.Number },
	ClickedRetryExisting: {},
	ClickedRetryOverrides: {},
	ChangedName: { value: Schema.String },
	ChangedDescription: { value: Schema.String },
	PickedZone: { zone: Schema.String },
	ClickedAddLayer: {},
	ClickedRemoveLayer: { key: Schema.String },
	/** `up` raises the layer over the one above it, as the form draws them top first. */
	ClickedMoveLayer: { key: Schema.String, direction: Direction },
	ChangedLayerText: { key: Schema.String, field: LayerField, value: Schema.String },
	PickedRotation: { key: Schema.String, rotation: RotationKind },
	PickedHandoffWeekday: { key: Schema.String, weekday: OnCallWeekday },
	/** A layer's "Add person" menu picked one. */
	PickedParticipant: { key: Schema.String, value: Schema.String },
	ClickedRemoveParticipant: { key: Schema.String, userId: UserId },
	ClickedMoveParticipant: { key: Schema.String, userId: UserId, direction: Direction },
	ClickedAddRestriction: { key: Schema.String },
	ClickedRemoveRestriction: { key: Schema.String, restrictionKey: Schema.String },
	ToggledRestrictionDay: { key: Schema.String, restrictionKey: Schema.String, weekday: OnCallWeekday },
	ChangedRestrictionTime: {
		key: Schema.String,
		restrictionKey: Schema.String,
		edge: Schema.Literals(["start", "end"]),
		value: Schema.String,
	},
	ClickedPreviewPrevious: {},
	ClickedPreviewNext: {},
	ClickedPreviewToday: {},
	PickedPreviewRange: { days: RangeDays },
	/** A gap in the summary: its bar on the timeline takes focus. */
	ClickedPreviewGap: { index: Schema.Number },
	ClickedSave: {},
	SucceededSave: { schedule: V2OnCallSchedule },
	FailedSave: { failure: LoadFailure },
})
export type ScheduleFormMessage = typeof ScheduleFormMessage.Type

/** The clock, read when the form opens and every 30 seconds after: a new schedule starts today. */
export const ReadScheduleClock = Command.make("scheduleForm/ReadClock", {}, () =>
	Effect.map(Clock.currentTimeMillis, (nowMs) => ScheduleFormMessage.ReadClock({ nowMs })),
)

/** Creates the schedule, or replaces `editingId`'s fields (its overrides are kept). */
export class SaveSchedule extends Command.Service<SaveSchedule>()("scheduleForm/Save", {
	args: { editingId: Schema.NullOr(OnCallScheduleId), payload: V2OnCallScheduleCreateParams },
	success: ScheduleFormMessage,
	invalidates: () => [OnCallSchedulesTag],
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			Effect.service(MapleApiV2Client),
			(client) =>
				({ editingId, payload }) =>
					saveOnCallSchedule(editingId, payload).pipe(
						Effect.provideService(MapleApiV2Client, client),
						Effect.match({
							onSuccess: (schedule) => ScheduleFormMessage.SucceededSave({ schedule }),
							onFailure: (failure) => ScheduleFormMessage.FailedSave({ failure }),
						}),
					),
		),
	)
}
