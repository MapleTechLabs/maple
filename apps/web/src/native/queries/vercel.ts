// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The Vercel pages' reads: the warehouse series and tables the drains fill, and the deployments
 * Vercel's API lists. The integration status is `VercelStatus` (`./integrations`), shared with the hub.
 */
import {
	VercelAiGatewayResponse,
	VercelDeploymentSummary,
	VercelInfraLatencyBucket,
	VercelInfraProject,
	VercelInfraRequestBucket,
	VercelSpeedInsightsResponse,
	VercelWebAnalyticsResponse,
} from "@maple/domain/http"
import { Command, Query } from "@effect/ui"
import { LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import {
	getVercelAiGateway,
	getVercelLatencyTimeseries,
	getVercelProjects,
	getVercelRequestTimeseries,
	getVercelSpeedInsights,
	getVercelWebAnalytics,
} from "@maple/web-data/warehouse/vercel-infra"
import { Effect, Schema } from "effect"
import { DEPLOYMENTS_LIMIT, SeriesInput, WindowInput } from "../../page/infra-integrations/vercel/data"
import { MapleInternalApiClient } from "../../platform/api-clients"
import { IntegrationStatusTag } from "./integrations"
import { warehouseRead } from "./warehouse"

/** Every Vercel read; Try again and Reload invalidate it. */
export const VercelTag = Query.Tag("vercel")

/** Reload and Try again on the metrics: every Vercel read refetches (a custom range keeps its window). */
export class RefreshVercel extends Command.Service<RefreshVercel>()("vercel/Refresh", {
	invalidates: () => [VercelTag],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

/** Try again on the connection's status. */
export class RefreshVercelStatus extends Command.Service<RefreshVercelStatus>()("vercel/RefreshStatus", {
	invalidates: () => [IntegrationStatusTag],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

const READ = { error: LoadFailure, staleTime: "30 seconds", tags: [VercelTag] } as const

const ORG = { orgId: Schema.String }

export class ListVercelProjects extends Query.Service<ListVercelProjects>()("maple/ListVercelProjects", {
	...READ,
	args: { ...ORG, startTime: Schema.String, endTime: Schema.String },
	success: Schema.Array(VercelInfraProject),
}) {
	static readonly layer = this.toLayer(({ startTime, endTime }) =>
		warehouseRead(
			Effect.map(getVercelProjects({ data: { startTime, endTime } }), (response) => response.projects),
		),
	)
}

/** The request series from the logs drain: the team's, or one project's. */
export class ReadVercelRequestSeries extends Query.Service<ReadVercelRequestSeries>()(
	"maple/ReadVercelRequestSeries",
	{ ...READ, args: { ...ORG, ...SeriesInput.fields }, success: Schema.Array(VercelInfraRequestBucket) },
) {
	static readonly layer = this.toLayer(({ orgId: _orgId, ...input }) =>
		warehouseRead(Effect.map(getVercelRequestTimeseries({ data: input }), (response) => response.buckets)),
	)
}

/** Edge latency, invocations and cold starts per bucket, from the traces drain. */
export class ReadVercelLatencySeries extends Query.Service<ReadVercelLatencySeries>()(
	"maple/ReadVercelLatencySeries",
	{ ...READ, args: { ...ORG, ...SeriesInput.fields }, success: Schema.Array(VercelInfraLatencyBucket) },
) {
	static readonly layer = this.toLayer(({ orgId: _orgId, ...input }) =>
		warehouseRead(Effect.map(getVercelLatencyTimeseries({ data: input }), (response) => response.buckets)),
	)
}

export class ReadVercelAiGateway extends Query.Service<ReadVercelAiGateway>()("maple/ReadVercelAiGateway", {
	...READ,
	args: { ...ORG, ...SeriesInput.fields },
	success: VercelAiGatewayResponse,
}) {
	static readonly layer = this.toLayer(({ orgId: _orgId, ...input }) =>
		warehouseRead(getVercelAiGateway({ data: input })),
	)
}

export class ReadVercelSpeedInsights extends Query.Service<ReadVercelSpeedInsights>()(
	"maple/ReadVercelSpeedInsights",
	{ ...READ, args: { ...ORG, ...WindowInput.fields }, success: VercelSpeedInsightsResponse },
) {
	static readonly layer = this.toLayer(({ orgId: _orgId, ...input }) =>
		warehouseRead(getVercelSpeedInsights({ data: input })),
	)
}

export class ReadVercelWebAnalytics extends Query.Service<ReadVercelWebAnalytics>()(
	"maple/ReadVercelWebAnalytics",
	{ ...READ, args: { ...ORG, ...WindowInput.fields }, success: VercelWebAnalyticsResponse },
) {
	static readonly layer = this.toLayer(({ orgId: _orgId, ...input }) =>
		warehouseRead(getVercelWebAnalytics({ data: input })),
	)
}

/** The newest deployments of one project, or of the whole team, from Vercel's API. */
export class ReadVercelDeployments extends Query.Service<ReadVercelDeployments>()(
	"maple/ReadVercelDeployments",
	{
		...READ,
		args: { ...ORG, projectId: Schema.optional(Schema.String) },
		success: Schema.Array(VercelDeploymentSummary),
	},
) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleInternalApiClient,
			(client) =>
				({ projectId }: { readonly projectId?: string | undefined }) =>
					client.integrations
						.vercelDeployments({
							query:
								projectId === undefined
									? { limit: DEPLOYMENTS_LIMIT }
									: { projectId, limit: DEPLOYMENTS_LIMIT },
						})
						.pipe(
							Effect.map((response) => response.deployments),
							Effect.mapError(toLoadFailure),
						),
		),
	)
}
