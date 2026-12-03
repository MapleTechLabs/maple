// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The anomaly page's messages, and the writes that answer with them. */
import { AnomalyIncidentId, ErrorIssueId } from "@maple/domain/http"
import { V2InvestigationCreateParams } from "@maple/domain/http/v2"
import { Command, UiSchema } from "@effect/ui"
import { Clock, Effect, Schema } from "effect"
import * as Chart from "@maple/views/charts/chart"
import { ThemeColors } from "@maple/views/charts/theme-colors"
import { LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { MapleApiV2Client } from "../../../platform/api-clients"
import { AnomalyIncidentTag, AnomalyTimeseriesTag } from "../../queries/anomalies"

export const AnomalyMessage = UiSchema.TaggedEnum({
	ReadClock: { nowMs: Schema.Number },
	/** Each live tick reads the clock, so relative times age with the data. */
	TickedLiveRefresh: { nowMs: Schema.Number },
	ClickedRetry: {},
	ClickedInvestigate: {},
	SucceededInvestigate: { id: Schema.String },
	FailedInvestigate: { failure: LoadFailure },
	ClickedResolve: {},
	ClosedResolveDialog: {},
	ClickedConfirmResolve: {},
	SucceededResolve: {},
	FailedResolve: { failure: LoadFailure },
	ClickedLinkIssue: {},
	ClosedLinkDialog: {},
	ClickedUnlink: {},
	SelectedLinkIssue: { issueId: ErrorIssueId },
	SucceededSetIssue: { issueId: Schema.NullOr(ErrorIssueId) },
	FailedSetIssue: { issueId: Schema.NullOr(ErrorIssueId), failure: LoadFailure },
	ToggledLinkScope: {},
	TypedLinkQuery: { query: Schema.String },
	CompletedLoadChartRuntime: {},
	FailedLoadChartRuntime: { reason: Schema.String },
	ResolvedThemeColors: { colors: ThemeColors },
	GotChartMessage: { message: Chart.Message },
	/** The context rail's sheet below `lg` asked to close. */
	ClosedRailSheet: {},
})
export type AnomalyMessage = typeof AnomalyMessage.Type

/** The clock, read once on entry for the relative times. */
export const ReadClock = Command.make("anomalies/ReadClock", {}, () =>
	Effect.map(Clock.currentTimeMillis, (nowMs) => AnomalyMessage.ReadClock({ nowMs })),
)

/** A live tick or Try again: the incident and its series read again. */
export class RefreshAnomaly extends Command.Service<RefreshAnomaly>()("anomalies/Refresh", {
	invalidates: () => [AnomalyIncidentTag, AnomalyTimeseriesTag],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

export class CreateInvestigation extends Command.Service<CreateInvestigation>()(
	"anomalies/CreateInvestigation",
	{
		args: { payload: V2InvestigationCreateParams },
		success: AnomalyMessage,
	},
) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const client = yield* MapleApiV2Client
			return ({ payload }) =>
				client.investigations.create({ payload }).pipe(
					Effect.match({
						onSuccess: (investigation) =>
							AnomalyMessage.SucceededInvestigate({ id: String(investigation.id) }),
						onFailure: (error) =>
							AnomalyMessage.FailedInvestigate({ failure: toLoadFailure(error) }),
					}),
				)
		}),
	)
}

export class ResolveIncident extends Command.Service<ResolveIncident>()("anomalies/Resolve", {
	args: { id: AnomalyIncidentId },
	success: AnomalyMessage,
	invalidates: () => [AnomalyIncidentTag],
}) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const client = yield* MapleApiV2Client
			return ({ id }) =>
				client.anomalies.resolveIncident({ params: { id } }).pipe(
					Effect.match({
						onSuccess: () => AnomalyMessage.SucceededResolve(),
						onFailure: (error) => AnomalyMessage.FailedResolve({ failure: toLoadFailure(error) }),
					}),
				)
		}),
	)
}

/** Links the incident to an error issue, or (`null`) takes the link away. */
export class SetIncidentIssue extends Command.Service<SetIncidentIssue>()("anomalies/SetIssue", {
	args: { id: AnomalyIncidentId, issueId: Schema.NullOr(ErrorIssueId) },
	success: AnomalyMessage,
	invalidates: () => [AnomalyIncidentTag],
}) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const client = yield* MapleApiV2Client
			return ({ id, issueId }) =>
				client.anomalies.setIncidentIssue({ params: { id }, payload: { issue_id: issueId } }).pipe(
					Effect.match({
						onSuccess: () => AnomalyMessage.SucceededSetIssue({ issueId }),
						onFailure: (error) =>
							AnomalyMessage.FailedSetIssue({ issueId, failure: toLoadFailure(error) }),
					}),
				)
		}),
	)
}
