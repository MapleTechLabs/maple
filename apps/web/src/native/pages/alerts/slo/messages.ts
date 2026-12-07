// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The SLO page's messages, and the writes and clock read that answer with them. */
import { SloId } from "@maple/domain"
import { V2Slo } from "@maple/domain/http/v2"
import { Command, UiSchema } from "effect/ui"
import * as Chart from "@maple/views/charts/chart"
import { LoadFailure } from "@maple/views/data/load-failure"
import { Clock, Effect, Schema } from "effect"
import { MapleApiV2Client } from "../../../../platform/api-clients"
import { deleteSlo, setSloAlerting } from "../../../model/alerts/shared/slo-commands"
import { RetrieveSlo, SlosTag } from "../../../queries/alerts"

export const SloMessage = UiSchema.TaggedEnum({
	ReadClock: { nowMs: Schema.Number },
	ClickedRetry: {},
	ClickedRetryStatus: {},
	ClickedRetryHistory: {},
	ChangedLiveIncidents: { isUnavailable: Schema.Boolean },
	ClickedRetryIncidents: {},
	ClickedToggleAlerting: {},
	SucceededToggleAlerting: { slo: V2Slo },
	FailedToggleAlerting: { failure: LoadFailure },
	ClickedDelete: {},
	RequestedCloseDeleteDialog: {},
	ClickedConfirmDelete: {},
	SucceededDeleteSlo: {},
	FailedDeleteSlo: { failure: LoadFailure },
	GotBudgetChartMessage: { message: Chart.Message },
	GotSliChartMessage: { message: Chart.Message },
})
export type SloMessage = typeof SloMessage.Type

/** The clock, read when the page opens: the incidents' "Opened" times count from it. */
export const ReadSloClock = Command.make("slo/ReadClock", {}, () =>
	Effect.map(Clock.currentTimeMillis, (nowMs) => SloMessage.ReadClock({ nowMs })),
)

/** Turns the SLO's burn-rate alerting on or off; the PATCH answers with the SLO as saved, which the page shows. */
export class ToggleSloAlerting extends Command.Service<ToggleSloAlerting>()("slos/ToggleAlerting", {
	args: { orgId: Schema.String, sloId: SloId, enabled: Schema.Boolean },
	success: SloMessage,
	writes: (success, { orgId, sloId }) =>
		success._tag === "SucceededToggleAlerting" ? [RetrieveSlo.set({ orgId, sloId }, success.slo)] : [],
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			Effect.service(MapleApiV2Client),
			(client) =>
				({ sloId, enabled }) =>
					setSloAlerting(sloId, enabled).pipe(
						Effect.provideService(MapleApiV2Client, client),
						Effect.match({
							onSuccess: (slo) => SloMessage.SucceededToggleAlerting({ slo }),
							onFailure: (failure) => SloMessage.FailedToggleAlerting({ failure }),
						}),
					),
		),
	)
}

/** Deletes the SLO with its burn-rate rule. */
export class DeleteSlo extends Command.Service<DeleteSlo>()("slos/Delete", {
	args: { sloId: SloId },
	success: SloMessage,
	invalidates: () => [SlosTag],
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			Effect.service(MapleApiV2Client),
			(client) =>
				({ sloId }) =>
					deleteSlo(sloId).pipe(
						Effect.provideService(MapleApiV2Client, client),
						Effect.match({
							onSuccess: () => SloMessage.SucceededDeleteSlo(),
							onFailure: (failure) => SloMessage.FailedDeleteSlo({ failure }),
						}),
					),
		),
	)
}
