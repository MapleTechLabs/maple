// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The uptime form's messages, and the writes that answer with them. */
import { UptimeMonitorId } from "@maple/domain"
import { AlertDestinationId } from "@maple/domain/http"
import { V2UptimeMonitor, V2UptimeMonitorTestResult } from "@maple/domain/http/v2"
import { UptimeMonitorKind } from "@maple/primitives"
import { Command, UiSchema } from "@effect/ui"
import { Effect, Schema } from "effect"
import { LoadFailure } from "@maple/views/data/load-failure"
import { trackProduct } from "../../../../data/analytics"
import { MapleApiV2Client } from "../../../../platform/api-clients"
import { saveMonitor, testMonitorConfig } from "../../../../page/kit/uptime/commands"
import {
	AssertionType,
	EveryUnit,
	GraceUnit,
	HttpMethod,
	MonitorKind,
	RecordType,
	ScheduleMode,
	TextField,
} from "../../../../page/kit/uptime/form"
import { UptimeMonitorsTag } from "../../../queries/alerts"

/** The part of an "Up when" row that changed. */
export const AssertionPart = Schema.Literals(["op", "target", "value"])

export const UptimeFormMessage = UiSchema.TaggedEnum({
	PickedKind: { kind: MonitorKind },
	ChangedText: { field: TextField, value: Schema.String },
	ChangedMethod: { method: HttpMethod },
	ChangedRecordType: { recordType: RecordType },
	ChangedScheduleMode: { mode: ScheduleMode },
	ChangedEveryUnit: { unit: EveryUnit },
	ChangedGraceUnit: { unit: GraceUnit },
	PickedInterval: { seconds: Schema.Number },
	AddedAssertion: {},
	RemovedAssertion: { id: Schema.Number },
	ChangedAssertionType: { id: Schema.Number, type: AssertionType },
	ChangedAssertion: { id: Schema.Number, part: AssertionPart, value: Schema.String },
	RemovedDestination: { id: AlertDestinationId },
	/** The "Add destination" menu picked one. */
	PickedDestination: { id: Schema.String },
	ClickedTest: {},
	SucceededTest: { result: V2UptimeMonitorTestResult },
	FailedTest: { failure: LoadFailure },
	ClickedSave: {},
	SucceededSave: { monitor: V2UptimeMonitor },
	FailedSave: { failure: LoadFailure },
})
export type UptimeFormMessage = typeof UptimeFormMessage.Type

/** Runs the draft's config once on the test endpoint; validation failures come back as the failure. */
export class TestUptimeDraft extends Command.Service<TestUptimeDraft>()("uptimeForm/Test", {
	args: { config: Schema.Unknown },
	success: UptimeFormMessage,
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			Effect.service(MapleApiV2Client),
			(client) =>
				({ config }) =>
					testMonitorConfig({ config }).pipe(
						Effect.provideService(MapleApiV2Client, client),
						Effect.match({
							onSuccess: (result) => UptimeFormMessage.SucceededTest({ result }),
							onFailure: (failure) => UptimeFormMessage.FailedTest({ failure }),
						}),
					),
		),
	)
}

/** Creates the monitor, or updates `editingId`; the raw payload is validated before it is sent. */
export class SaveUptimeDraft extends Command.Service<SaveUptimeDraft>()("uptimeForm/Save", {
	args: { editingId: Schema.NullOr(UptimeMonitorId), payload: Schema.Unknown },
	success: UptimeFormMessage,
	invalidates: () => [UptimeMonitorsTag],
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			Effect.service(MapleApiV2Client),
			(client) =>
				({ editingId, payload }) =>
					saveMonitor(editingId, payload).pipe(
						Effect.provideService(MapleApiV2Client, client),
						Effect.match({
							onSuccess: (monitor) => UptimeFormMessage.SucceededSave({ monitor }),
							onFailure: (failure) => UptimeFormMessage.FailedSave({ failure }),
						}),
					),
		),
	)
}

/** A created monitor is the `uptime_monitor_created` product event. */
export class TrackMonitorCreated extends Command.Service<TrackMonitorCreated>()("uptimeForm/TrackCreated", {
	args: { kind: UptimeMonitorKind },
}) {
	static readonly layer = this.toLayer(({ kind }) => trackProduct("uptime_monitor_created", { kind }))
}
