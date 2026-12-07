// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The incident page's messages, and the writes that answer with them. */
import { AlertIncidentId } from "@maple/domain/http"
import { V2AlertIncident, V2AlertSilence, V2InvestigationCreateParams } from "@maple/domain/http/v2"
import { Command, UiSchema } from "effect/ui"
import * as Chart from "@maple/views/charts/chart"
import { LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Clock, Effect, Schema } from "effect"
import { trackProduct } from "../../../../data/analytics"
import { MapleApiV2Client } from "../../../../platform/api-clients"
import { resolveIncident, setIncidentAcknowledged } from "../../../model/alerts/shared/commands"
import { AlertIncidentsSnapshotTag } from "../../../queries/alerts-snapshot"
import { InvestigationsTag } from "../../../queries/alerts-core"

export const IncidentMessage = UiSchema.TaggedEnum({
	ReadClock: { nowMs: Schema.Number },
	/** The minute clock while the incident is open, so a silence badge ends on time. */
	TickedClock: { nowMs: Schema.Number },
	/** The live incidents changed; a change to this incident's row reads the clock again. */
	ChangedIncidentRows: {},
	/** The escalation run answered; a step that paged people shows in the activity. */
	ChangedEscalation: {},
	ClickedAcknowledge: { acknowledged: Schema.Boolean },
	SucceededAcknowledge: { acknowledged: Schema.Boolean, incident: V2AlertIncident },
	FailedAcknowledge: { acknowledged: Schema.Boolean, failure: LoadFailure },
	ClickedResolve: {},
	ClosedResolveDialog: {},
	ClickedConfirmResolve: {},
	SucceededResolve: { incident: V2AlertIncident },
	FailedResolve: { failure: LoadFailure },
	ClickedInvestigate: {},
	SucceededInvestigate: { id: Schema.String },
	FailedInvestigate: { failure: LoadFailure },
	ClickedSilence: {},
	ClosedSilence: {},
	CreatedSilence: { silence: V2AlertSilence },
	FailedSilence: { message: Schema.String },
	GotChartMessage: { message: Chart.Message },
	GotAnomalyChartMessage: { message: Chart.Message },
	/** The incidents' sync stalled: ask the app to reconnect it. */
	ClickedReconnect: {},
})
export type IncidentMessage = typeof IncidentMessage.Type

export const ReadClock = Command.make("alertIncident/ReadClock", {}, () =>
	Effect.map(Clock.currentTimeMillis, (nowMs) => IncidentMessage.ReadClock({ nowMs })),
)

export class SetAcknowledged extends Command.Service<SetAcknowledged>()("alertIncident/SetAcknowledged", {
	args: { incidentId: AlertIncidentId, acknowledged: Schema.Boolean },
	success: IncidentMessage,
	invalidates: () => [AlertIncidentsSnapshotTag],
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			Effect.service(MapleApiV2Client),
			(client) =>
				({ incidentId, acknowledged }) =>
					setIncidentAcknowledged(incidentId, acknowledged).pipe(
						Effect.provideService(MapleApiV2Client, client),
						Effect.match({
							onSuccess: (incident) =>
								IncidentMessage.SucceededAcknowledge({ acknowledged, incident }),
							onFailure: (failure) =>
								IncidentMessage.FailedAcknowledge({
									acknowledged,
									failure: toLoadFailure(failure),
								}),
						}),
					),
		),
	)
}

export class ResolveIncident extends Command.Service<ResolveIncident>()("alertIncident/Resolve", {
	args: { incidentId: AlertIncidentId },
	success: IncidentMessage,
	invalidates: () => [AlertIncidentsSnapshotTag],
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			Effect.service(MapleApiV2Client),
			(client) =>
				({ incidentId }) =>
					resolveIncident(incidentId).pipe(
						Effect.provideService(MapleApiV2Client, client),
						Effect.match({
							onSuccess: (incident) => IncidentMessage.SucceededResolve({ incident }),
							onFailure: (failure) =>
								IncidentMessage.FailedResolve({ failure: toLoadFailure(failure) }),
						}),
					),
		),
	)
}

/** An acknowledgement that landed is the `alert_incident_acknowledged` product event. */
export class TrackAcknowledged extends Command.Service<TrackAcknowledged>()(
	"alertIncident/TrackAcknowledged",
	{},
) {
	static readonly layer = this.toLayer(() => trackProduct("alert_incident_acknowledged"))
}

export class CreateInvestigation extends Command.Service<CreateInvestigation>()("alertIncident/Investigate", {
	args: { payload: V2InvestigationCreateParams },
	success: IncidentMessage,
	invalidates: () => [InvestigationsTag],
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			Effect.service(MapleApiV2Client),
			(client) =>
				({ payload }) =>
					client.investigations.create({ payload }).pipe(
						Effect.match({
							onSuccess: (investigation) =>
								IncidentMessage.SucceededInvestigate({ id: String(investigation.id) }),
							onFailure: (failure) =>
								IncidentMessage.FailedInvestigate({ failure: toLoadFailure(failure) }),
						}),
					),
		),
	)
}
