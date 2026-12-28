/**
 * The Vercel pages' reads: the warehouse series and tables the drains fill, and the deployments
 * Vercel's API lists. The integration status is `VercelStatus` (`./integrations`), shared with the hub.
 */
import {
	VERCEL_DEPLOYMENTS_MAX_LIMIT,
	VercelAiGatewayResponse,
	VercelDeploymentSummary,
	VercelInfraBreakdownRow,
	VercelInfraDependency,
	VercelInfraFunction,
	VercelInfraFunctionBucket,
	VercelInfraLatencyBucket,
	VercelInfraProjectDetailResponse,
	VercelInfraProject,
	VercelInfraRequestBucket,
	VercelSpeedInsightsResponse,
	VercelWebAnalyticsResponse,
} from "@maple/domain/http"
import { Command, Query } from "effect/ui"
import { LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import {
	getVercelAiGateway,
	getVercelBreakdown,
	getVercelDependencies,
	getVercelFunctions,
	getVercelFunctionTimeseries,
	getVercelLatencyTimeseries,
	getVercelProjectDetail,
	getVercelProjects,
	getVercelRequestTimeseries,
	getVercelSpeedInsights,
	getVercelWebAnalytics,
} from "@maple/web-data/warehouse/vercel-infra"
import { Array as Arr, Effect, Option, Schema } from "effect"
import {
	BreakdownInput,
	DEPLOYMENTS_LIMIT,
	withOlderProduction,
	FunctionSeriesInput,
	ProjectInput,
	SeriesInput,
	WindowInput,
} from "../pages/infra-integrations/model/vercel/data"
import { MapleInternalApiClient } from "../platform/api-clients"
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
	"breakdown",
	"detail",
	"functions",
	"functionSeries",
	"dependencies",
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
	breakdown: Query.Tag("vercel/breakdown"),
	detail: Query.Tag("vercel/detail"),
	functions: Query.Tag("vercel/functions"),
	functionSeries: Query.Tag("vercel/functionSeries"),
	dependencies: Query.Tag("vercel/dependencies"),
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

/**
 * The newest deployments of one project, or of the whole team, newest first: `DEPLOYMENTS_LIMIT` of
 * any kind, then the older production ones, which previews would push out and the charts mark.
 */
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
				({ projectId }: { readonly projectId?: string | undefined }) => {
					const scope = Option.match(Option.fromUndefinedOr(projectId), {
						onNone: () => undefined,
						onSome: (value) => ({ projectId: value }),
					})
					return Effect.all(
						[
							client.integrations.vercelDeployments({
								query: { ...scope, limit: DEPLOYMENTS_LIMIT },
							}),
							client.integrations.vercelDeployments({
								query: {
									...scope,
									limit: VERCEL_DEPLOYMENTS_MAX_LIMIT,
									target: "production",
								},
							}),
						],
						{ concurrency: 2 },
					).pipe(
						Effect.mapBoth({
							onSuccess: ([newest, production]) =>
								withOlderProduction(newest.deployments, production.deployments),
							onFailure: toLoadFailure,
						}),
					)
				},
		),
	)
}

/** The traffic tab's breakdown: one project's requests by one log attribute. */
export class ReadVercelBreakdown extends Query.Service<ReadVercelBreakdown>()("maple/ReadVercelBreakdown", {
	...read("breakdown"),
	args: { ...ORG, ...BreakdownInput.fields },
	success: Schema.Array(VercelInfraBreakdownRow),
}) {
	static readonly layer = this.toLayer(({ orgId: _orgId, ...input }) =>
		warehouseRead(Effect.map(getVercelBreakdown({ data: input }), (response) => response.rows)),
	)
}

/** One project's error-log patterns. */
export class ReadVercelProjectDetail extends Query.Service<ReadVercelProjectDetail>()(
	"maple/ReadVercelProjectDetail",
	{
		...read("detail"),
		args: { ...ORG, ...ProjectInput.fields },
		success: VercelInfraProjectDetailResponse,
	},
) {
	static readonly layer = this.toLayer(({ orgId: _orgId, ...input }) =>
		warehouseRead(getVercelProjectDetail({ data: input })),
	)
}

export class ReadVercelFunctions extends Query.Service<ReadVercelFunctions>()("maple/ReadVercelFunctions", {
	...read("functions"),
	args: { ...ORG, ...ProjectInput.fields },
	success: Schema.Array(VercelInfraFunction),
}) {
	static readonly layer = this.toLayer(({ orgId: _orgId, ...input }) =>
		warehouseRead(Effect.map(getVercelFunctions({ data: input }), (response) => response.functions)),
	)
}

/** One project's functions per bucket, for every route or the picked one. */
export class ReadVercelFunctionSeries extends Query.Service<ReadVercelFunctionSeries>()(
	"maple/ReadVercelFunctionSeries",
	{
		...read("functionSeries"),
		args: { ...ORG, ...FunctionSeriesInput.fields },
		success: Schema.Array(VercelInfraFunctionBucket),
	},
) {
	static readonly layer = this.toLayer(({ orgId: _orgId, ...input }) =>
		warehouseRead(
			Effect.map(getVercelFunctionTimeseries({ data: input }), (response) => response.buckets),
		),
	)
}

/** The hosts one project's functions called. */
export class ReadVercelDependencies extends Query.Service<ReadVercelDependencies>()(
	"maple/ReadVercelDependencies",
	{
		...read("dependencies"),
		args: { ...ORG, ...ProjectInput.fields },
		success: Schema.Array(VercelInfraDependency),
	},
) {
	static readonly layer = this.toLayer(({ orgId: _orgId, ...input }) =>
		warehouseRead(
			Effect.map(getVercelDependencies({ data: input }), (response) => response.dependencies),
		),
	)
}
