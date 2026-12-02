// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The uptime monitor page's messages, and the writes and clock read that answer with them. */
import { UptimeMonitorId } from "@maple/domain"
import { V2UptimeMonitor, V2UptimeMonitorConfig, V2UptimeMonitorTestResult } from "@maple/domain/http/v2"
import { Command, UiSchema } from "@effect/ui"
import * as Chart from "@maple/views/charts/chart"
import { LoadFailure } from "@maple/views/data/load-failure"
import { Clock, Effect, Schema } from "effect"
import { setMonitorEnabled, testMonitorConfig } from "../../../../page/kit/uptime/commands"
import { MapleApiV2Client } from "../../../../platform/api-clients"
import { RetrieveUptimeMonitor } from "../../../queries/alerts"
import { ChecksFilter, UptimeWindow } from "./stats"

export const UptimeMonitorMessage = UiSchema.TaggedEnum({
	ReadClock: { nowMs: Schema.Number },
	ClickedRetry: {},
	ClickedRetryStats: {},
	ClickedToggle: {},
	SucceededToggleMonitor: { monitor: V2UptimeMonitor },
	FailedToggleMonitor: { failure: LoadFailure },
	ClickedCheckNow: {},
	SucceededCheckMonitorNow: { result: V2UptimeMonitorTestResult },
	FailedCheckMonitorNow: { failure: LoadFailure },
	PickedWindow: { window: UptimeWindow },
	PickedChecksFilter: { filter: ChecksFilter },
	HoveredCheck: { index: Schema.NullOr(Schema.Number) },
	GotChartMessage: { message: Chart.Message },
	GotPhaseChartMessage: { message: Chart.Message },
})
export type UptimeMonitorMessage = typeof UptimeMonitorMessage.Type
const Msg = UptimeMonitorMessage

/** The clock, read when the page opens: the status's "for 6m" and the last check's age count from it. */
export const ReadUptimeClock = Command.make("uptime/ReadClock", {}, () =>
	Effect.map(Clock.currentTimeMillis, (nowMs) => Msg.ReadClock({ nowMs })),
)

/** Pauses or resumes the monitor; the PATCH answers with the monitor as saved, which the page shows. */
export class ToggleMonitorEnabled extends Command.Service<ToggleMonitorEnabled>()("uptime/ToggleEnabled", {
	args: { orgId: Schema.String, monitorId: UptimeMonitorId, enabled: Schema.Boolean },
	success: UptimeMonitorMessage,
	writes: (success, { orgId, monitorId }) =>
		success._tag === "SucceededToggleMonitor"
			? [RetrieveUptimeMonitor.set({ orgId, monitorId }, success.monitor)]
			: [],
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			Effect.service(MapleApiV2Client),
			(client) =>
				({ monitorId, enabled }) =>
					setMonitorEnabled(monitorId, enabled).pipe(
						Effect.provideService(MapleApiV2Client, client),
						Effect.match({
							onSuccess: (monitor) => Msg.SucceededToggleMonitor({ monitor }),
							onFailure: (failure) => Msg.FailedToggleMonitor({ failure }),
						}),
					),
		),
	)
}

/** "Check now": one HTTP check with the saved config, nothing stored. */
export class CheckMonitorNow extends Command.Service<CheckMonitorNow>()("uptime/CheckNow", {
	args: { config: V2UptimeMonitorConfig },
	success: UptimeMonitorMessage,
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			Effect.service(MapleApiV2Client),
			(client) =>
				({ config }) =>
					testMonitorConfig({ config }).pipe(
						Effect.provideService(MapleApiV2Client, client),
						Effect.match({
							onSuccess: (result) => Msg.SucceededCheckMonitorNow({ result }),
							onFailure: (failure) => Msg.FailedCheckMonitorNow({ failure }),
						}),
					),
		),
	)
}
