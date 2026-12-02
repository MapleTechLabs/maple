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
import { Array as Arr, Effect, Schema } from "effect"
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

/** One read's Try again: the slot whose read refetches. */
export const VercelSlot = Schema.Literals([
	"projects",
	"buckets",
	"latency",
	"aiGateway",
	"deployments",
	"speedInsights",
	"webAnalytics",
])
export type VercelSlot = typeof VercelSlot.Type

const SLOT_TAGS = {
	projects: Query.Tag("vercel/projects"),
	buckets: Query.Tag("vercel/buckets"),
	latency: Query.Tag("vercel/latency"),
	aiGateway: Query.Tag("vercel/aiGateway"),
	deployments: Query.Tag("vercel/deployments"),
	speedInsights: Query.Tag("vercel/speedInsights"),
	webAnalytics: Query.Tag("vercel/webAnalytics"),
} as const satisfies Record<VercelSlot, Query.Tag>

/** Try again on one read, or the empty page's poll over several: only those slots refetch. */
export class RetryVercel extends Command.Service<RetryVercel>()("vercel/Retry", {
	args: { slots: Schema.Array(VercelSlot) },
	invalidates: ({ slots }) => Arr.map(slots, (slot) => SLOT_TAGS[slot]),
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

/** Try again on the connection's status. */
export class RefreshVercelStatus extends Command.Service<RefreshVercelStatus>()("vercel/RefreshStatus", {
	invalidates: () => [IntegrationStatusTag],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

const read = (slot: VercelSlot) =>
	({ error: LoadFailure, staleTime: "30 seconds", tags: [VercelTag, SLOT_TAGS[slot]] }) as const

const ORG = { orgId: Schema.String }

export class ListVercelProjects extends Query.Service<ListVercelProjects>()("maple/ListVercelProjects", {
	...read("projects"),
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
	{
		...read("buckets"),
		args: { ...ORG, ...SeriesInput.fields },
		success: Schema.Array(VercelInfraRequestBucket),
	},
) {
	static readonly layer = this.toLayer(({ orgId: _orgId, ...input }) =>
		warehouseRead(
			Effect.map(getVercelRequestTimeseries({ data: input }), (response) => response.buckets),
		),
	)
}

/** Edge latency, invocations and cold starts per bucket, from the traces drain. */
export class ReadVercelLatencySeries extends Query.Service<ReadVercelLatencySeries>()(
	"maple/ReadVercelLatencySeries",
	{
		...read("latency"),
		args: { ...ORG, ...SeriesInput.fields },
		success: Schema.Array(VercelInfraLatencyBucket),
	},
) {
	static readonly layer = this.toLayer(({ orgId: _orgId, ...input }) =>
		warehouseRead(
			Effect.map(getVercelLatencyTimeseries({ data: input }), (response) => response.buckets),
		),
	)
}

export class ReadVercelAiGateway extends Query.Service<ReadVercelAiGateway>()("maple/ReadVercelAiGateway", {
	...read("aiGateway"),
	args: { ...ORG, ...SeriesInput.fields },
	success: VercelAiGatewayResponse,
}) {
	static readonly layer = this.toLayer(({ orgId: _orgId, ...input }) =>
		warehouseRead(getVercelAiGateway({ data: input })),
	)
}

export class ReadVercelSpeedInsights extends Query.Service<ReadVercelSpeedInsights>()(
	"maple/ReadVercelSpeedInsights",
	{
		...read("speedInsights"),
		args: { ...ORG, ...WindowInput.fields },
		success: VercelSpeedInsightsResponse,
	},
) {
	static readonly layer = this.toLayer(({ orgId: _orgId, ...input }) =>
		warehouseRead(getVercelSpeedInsights({ data: input })),
	)
}

export class ReadVercelWebAnalytics extends Query.Service<ReadVercelWebAnalytics>()(
	"maple/ReadVercelWebAnalytics",
	{ ...read("webAnalytics"), args: { ...ORG, ...WindowInput.fields }, success: VercelWebAnalyticsResponse },
) {
	static readonly layer = this.toLayer(({ orgId: _orgId, ...input }) =>
		warehouseRead(getVercelWebAnalytics({ data: input })),
	)
}

/** The newest deployments of one project, or of the whole team, from Vercel's API. */
export class ReadVercelDeployments extends Query.Service<ReadVercelDeployments>()(
	"maple/ReadVercelDeployments",
	{
		...read("deployments"),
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
							Effect.mapBoth({
								onSuccess: (response) => response.deployments,
								onFailure: toLoadFailure,
							}),
						),
		),
	)
}
