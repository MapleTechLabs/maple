// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** One anomaly incident, its signal series and the error issues it can link to, as queries. */
import { AnomalyIncidentId, ErrorIssueId } from "@maple/domain/http"
import { V2AnomalyIncident, V2AnomalyIncidentTimeseries, V2ErrorIssue } from "@maple/domain/http/v2"
import { Query } from "@effect/ui"
import { Effect, Schema } from "effect"
import { LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { MapleApiV2Client } from "../../platform/api-clients"

/** Every read of one incident; a resolve or a link change invalidates it. */
export const AnomalyIncidentTag = Query.Tag("anomalyIncident")
/** The incident's signal series; a live tick refreshes it. */
export const AnomalyTimeseriesTag = Query.Tag("anomalyTimeseries")

export class GetAnomalyIncident extends Query.Service<GetAnomalyIncident>()("maple/GetAnomalyIncident", {
	args: { orgId: Schema.String, id: AnomalyIncidentId },
	success: V2AnomalyIncident,
	error: LoadFailure,
	staleTime: "15 seconds",
	tags: [AnomalyIncidentTag],
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleApiV2Client,
			(client) =>
				({ id }) =>
					Effect.mapError(client.anomalies.getIncident({ params: { id } }), toLoadFailure),
		),
	)
}

export class GetAnomalyTimeseries extends Query.Service<GetAnomalyTimeseries>()(
	"maple/GetAnomalyTimeseries",
	{
		args: { orgId: Schema.String, id: AnomalyIncidentId },
		success: V2AnomalyIncidentTimeseries,
		error: LoadFailure,
		staleTime: "15 seconds",
		tags: [AnomalyTimeseriesTag],
	},
) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleApiV2Client,
			(client) =>
				({ id }) =>
					Effect.mapError(
						client.anomalies.getIncidentTimeseries({ params: { id }, query: {} }),
						toLoadFailure,
					),
		),
	)
}

/** One error issue: the card of the issue an anomaly links to. */
export class GetErrorIssue extends Query.Service<GetErrorIssue>()("maple/GetErrorIssue", {
	args: { orgId: Schema.String, id: ErrorIssueId },
	success: V2ErrorIssue,
	error: LoadFailure,
	staleTime: "1 minute",
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleApiV2Client,
			(client) =>
				({ id }) =>
					Effect.mapError(
						client.errorIssues.retrieve({ params: { id }, query: {} }),
						toLoadFailure,
					),
		),
	)
}

/** The first 100 error issues, of one service or (`null`) of all. */
export class ListLinkableIssues extends Query.Service<ListLinkableIssues>()("maple/ListLinkableIssues", {
	args: { orgId: Schema.String, serviceName: Schema.NullOr(Schema.String) },
	success: Schema.Array(V2ErrorIssue),
	error: LoadFailure,
	staleTime: "1 minute",
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleApiV2Client,
			(client) =>
				({ serviceName }) =>
					client.errorIssues
						.list({
							query:
								serviceName === null
									? { limit: 100 }
									: { service_name: serviceName, limit: 100 },
						})
						.pipe(Effect.mapBoth({ onSuccess: (page) => page.data, onFailure: toLoadFailure })),
		),
	)
}
