// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Deployments page's reads: the newest deploys, and one deploy with its graph and diff. */
import { Query } from "@effect/ui"
import { V2Deployment, V2DeploymentDetail } from "@maple/domain/http/v2"
import { LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { DeploymentId } from "@maple/primitives"
import { Effect, Schema } from "effect"
import { MapleApiV2Client } from "../../platform/api-clients"

/** Every deployments query; recording happens from CI, so this is only a manual refresh. */
export const DeploymentsTag = Query.Tag("deployments")

/** The page lists the newest this many; older deploys stay in the API. */
export const DEPLOYMENTS_LIST_LIMIT = 100

export class ListDeployments extends Query.Service<ListDeployments>()("maple/ListDeployments", {
	args: { orgId: Schema.String },
	success: Schema.Array(V2Deployment),
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [DeploymentsTag],
}) {
	static readonly layer = this.toLayer(() =>
		Effect.flatMap(MapleApiV2Client, (client) =>
			client.deployments.list({ query: { limit: DEPLOYMENTS_LIST_LIMIT } }),
		).pipe(Effect.mapBoth({ onSuccess: (page) => page.data, onFailure: toLoadFailure })),
	)
}

export class ReadDeployment extends Query.Service<ReadDeployment>()("maple/ReadDeployment", {
	args: { orgId: Schema.String, id: DeploymentId },
	success: V2DeploymentDetail,
	error: LoadFailure,
	// A recorded deploy never changes.
	staleTime: "1 hour",
	tags: [DeploymentsTag],
}) {
	static readonly layer = this.toLayer(({ id }) =>
		Effect.flatMap(MapleApiV2Client, (client) => client.deployments.get({ params: { id } })).pipe(
			Effect.mapError(toLoadFailure),
		),
	)
}
