/** The Deployments page's reads: the newest deploys, and one deploy with its graph and diff. */
import { Query } from "effect/ui"
import { isoTimestamp, V2Deployment, V2DeploymentDetail } from "@maple/domain/http/v2"
import { LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { DeploymentId } from "@maple/primitives"
import { Number as Num, Effect, Schema, Option } from "effect"
import { DeploymentTrafficRequest, DeploymentTrafficRow } from "@maple/domain/http"
import { latestSnapshots } from "../kit/deployment-resources"
import { formatWarehouseDateTime } from "@maple/query-client"
import { MapleInternalApiClient, MapleApiV2Client } from "../platform/api-clients"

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

export const Traffic = Schema.Struct({
	before: Schema.Array(DeploymentTrafficRow),
	after: Schema.Array(DeploymentTrafficRow),
})
export type Traffic = typeof Traffic.Type

/** The two reads never include the rollout itself. No per-service fanout. */
export class ReadRollout extends Query.Service<ReadRollout>()("maple/ReadRollout", {
	args: {
		orgId: Schema.String,
		id: DeploymentId,
		targets: DeploymentTrafficRequest.fields.targets,
		environment: Schema.String,
		region: Schema.optionalKey(Schema.String),
		start: Schema.Number,
		finish: Schema.Number,
		end: Schema.Number,
	},
	success: Traffic,
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [DeploymentsTag],
}) {
	static readonly layer = this.toLayer(({ targets, environment, region, start, finish, end }) =>
		Effect.gen(function* () {
			const client = yield* MapleInternalApiClient
			const read = (from: number, to: number) =>
				client.queryEngine
					.deploymentTraffic({
						payload: new DeploymentTrafficRequest({
							targets,
							environment,
							...Option.match(Option.fromUndefinedOr(region), {
								onNone: () => undefined,
								onSome: (region) => ({ region }),
							}),
							startTime: formatWarehouseDateTime(from),
							endTime: formatWarehouseDateTime(to),
						}),
					})
					.pipe(Effect.map((response) => response.rows))
			return yield* Effect.all(
				{
					before: read(Num.subtract(start, Num.subtract(end, finish)), start),
					after: read(finish, end),
				},
				{ concurrency: 2 },
			)
		}).pipe(Effect.mapError(toLoadFailure)),
	)
}

const TOPOLOGY_LIMIT = 8

/** Keep the most recent snapshot per stack and stage, including a failed deploy's partial state.
 * Bound the enrichment separately from the map's traffic query. */
export class ReadTopology extends Query.Service<ReadTopology>()("maple/ReadTopology", {
	args: {
		orgId: Schema.String,
		environments: Schema.optional(Schema.Array(Schema.String)),
		asOf: Schema.optional(Schema.Number),
	},
	success: Schema.Struct({ deployments: Schema.Array(V2DeploymentDetail), hasMore: Schema.Boolean }),
	error: LoadFailure,
	staleTime: "1 minute",
	tags: [DeploymentsTag],
}) {
	static readonly layer = this.toLayer(({ environments, asOf }) =>
		Effect.gen(function* () {
			const client = yield* MapleApiV2Client
			const page = yield* client.deployments.list({
				query: {
					limit: TOPOLOGY_LIMIT,
					environment: environments,
					finished_to: Option.getOrUndefined(
						Option.map(Option.fromUndefinedOr(asOf), isoTimestamp),
					),
					latest_snapshots: "true",
				},
			})
			const latest = latestSnapshots(page.data, asOf, environments)
			const deployments = yield* Effect.forEach(
				latest,
				({ id }) => client.deployments.get({ params: { id } }),
				{
					concurrency: 3,
				},
			)
			return { deployments, hasMore: page.has_more }
		}).pipe(Effect.mapError(toLoadFailure)),
	)
}
